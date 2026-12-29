import os
import threading
import time
import uuid
import logging
import shutil
import tempfile
import requests
import re
import json
import mimetypes
from contextlib import asynccontextmanager
from dotenv import load_dotenv
from pathlib import Path
from urllib.parse import urlparse
from typing import Any, AsyncGenerator
from starlette.background import BackgroundTask
from yt_dlp.utils import PagedList

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, HttpUrl
from yt_dlp import YoutubeDL

load_dotenv(Path(__file__).resolve().parent / ".env")

logger = logging.getLogger(__name__)

@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncGenerator[None, None]:
    def cleanup_loop():
        while True:
            cleanup_expired_downloads()
            time.sleep(60 * 60)

    threading.Thread(target=cleanup_loop, daemon=True).start()
    yield


app = FastAPI(title="VidOn API", version="0.3.0", lifespan=lifespan)
allowed_hosts = ["127.0.0.1", "localhost", "testserver"]
render_hostname = os.getenv("RENDER_EXTERNAL_HOSTNAME", "").strip()
if render_hostname:
    allowed_hosts.append(render_hostname)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=allowed_hosts)

cors_origins = [
    origin.strip()
    for origin in os.getenv("VIDON_CORS_ORIGINS", "").split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_origin_regex=r"https://[a-zA-Z0-9-]+\.vercel\.app",
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)

ROOT = Path(os.getenv("VIDON_DOWNLOADS_DIR", str(Path(__file__).resolve().parent.parent / "downloads")))
ROOT.mkdir(parents=True, exist_ok=True)
TEMP_ROOT = ROOT / "_temporary_jobs"
jobs: dict[str, dict] = {}
job_clients: dict[str, str] = {}
job_files: dict[tuple[str, str], Path] = {}
cooldowns: dict[str, float] = {}
request_times: dict[str, list[float]] = {}
job_lock = threading.Lock()
cooldown_lock = threading.Lock()
rate_limit_lock = threading.Lock()
COOLDOWN_SECONDS = 60 * 60
MAX_REQUESTS_PER_MINUTE = 10
MAX_ACTIVE_JOBS = 4


def client_ip(request: Request) -> str:
    forwarded_for = request.headers.get("x-forwarded-for", "")
    if forwarded_for:
        return forwarded_for.split(",")[-1].strip()
    return request.client.host if request.client else "unknown"


def enforce_request_limit(ip: str):
    now = time.monotonic()
    with rate_limit_lock:
        recent = [timestamp for timestamp in request_times.get(ip, []) if now - timestamp < 60]
        if len(recent) >= MAX_REQUESTS_PER_MINUTE:
            retry_after = max(1, int(60 - (now - recent[0])))
            request_times[ip] = recent
            raise HTTPException(
                429,
                "Too many requests. Wait a minute before trying again.",
                headers={"Retry-After": str(retry_after)},
            )
        recent.append(now)
        request_times[ip] = recent


def register_job(ip: str, job_id: str, job: dict):
    if job.get("provider") == "YouTube":
        enforce_youtube_cooldown(ip)

    with job_lock:
        active_jobs = [
            active_id for active_id, active_job in jobs.items()
            if not active_job["finished"]
        ]
        if any(job_clients.get(active_id) == ip for active_id in active_jobs):
            raise HTTPException(409, "A download is already running from this connection.")
        if len(active_jobs) >= MAX_ACTIVE_JOBS:
            raise HTTPException(429, "The service is busy. Wait for a download to finish, then retry.")
        jobs[job_id] = job
        job_clients[job_id] = ip


def set_youtube_cooldown(ip: str):
    with cooldown_lock:
        cooldowns[ip] = time.monotonic() + COOLDOWN_SECONDS


def enforce_youtube_cooldown(ip: str):
    now = time.monotonic()
    with cooldown_lock:
        expires_at = cooldowns.get(ip, 0)
        if expires_at > now:
            retry_after = max(1, int(expires_at - now))
            raise HTTPException(
                429,
                "YouTube temporarily blocked requests from this server. Downloads from this IP are paused for about an hour; wait for the cooldown or use a supported source.",
                headers={"Retry-After": str(retry_after)},
            )
        cooldowns.pop(ip, None)


def cleanup_expired_downloads():
    now = time.monotonic()
    with rate_limit_lock:
        for ip, timestamps in list(request_times.items()):
            recent = [timestamp for timestamp in timestamps if now - timestamp < 60]
            if recent:
                request_times[ip] = recent
            else:
                request_times.pop(ip, None)
    with cooldown_lock:
        for ip, expires_at in list(cooldowns.items()):
            if expires_at <= now:
                cooldowns.pop(ip, None)
    if not TEMP_ROOT.is_dir():
        return
    cutoff = time.time() - 24 * 60 * 60
    for job_id, job in list(jobs.items()):
        if job.get("finished_at", cutoff) >= cutoff:
            continue
        jobs.pop(job_id, None)
        job_clients.pop(job_id, None)
        for key, path in list(job_files.items()):
            if key[0] == job_id:
                job_files.pop(key, None)
    for folder in TEMP_ROOT.iterdir():
        if folder.is_symlink() or not folder.is_dir() or folder.parent != TEMP_ROOT:
            continue
        if folder.name in jobs and not jobs[folder.name]["finished"]:
            continue
        files = list(folder.iterdir())
        latest_write = max(
            [folder.stat().st_mtime, *(path.stat().st_mtime for path in files)]
        )
        if latest_write >= cutoff:
            continue
        for path in files:
            if path.is_file() and not path.is_symlink():
                path.unlink()
        try:
            folder.rmdir()
        except OSError:
            continue
        jobs.pop(folder.name, None)
        job_clients.pop(folder.name, None)
        for key in [key for key in job_files if key[0] == folder.name]:
            job_files.pop(key, None)


def social_platform(raw_url: str) -> str:
    host = (urlparse(raw_url).hostname or "").lower()
    if "instagram.com" in host:
        return "Instagram"
    if "snapchat.com" in host:
        return "Snapchat"
    return "Facebook"


class PlaylistRequest(BaseModel):
    url: str


class Video(BaseModel):
    id: str
    title: str
    index: int


class DownloadRequest(BaseModel):
    playlist: str
    quality: str  # "best", "1080" or "720"
    videos: list[Video]


class SocialDownloadRequest(BaseModel):
    url: HttpUrl


class YoutubeRequest(BaseModel):
    url: HttpUrl
    quality: str = "best"  # "best", "1080", "720" or "mp3"


def remove_cookie_copy(cookie_copy: Path | None):
    if cookie_copy is None:
        return
    try:
        cookie_copy.unlink(missing_ok=True)
    except OSError:
        logger.exception("Could not remove temporary YouTube cookie copy")


def apply_format(options: dict[str, Any], quality: str) -> Path | None:
    options["extractor_args"] = {"youtube": {"player_client": ["mweb"]}}

    cookie_file = os.getenv("YTDLP_COOKIES_FILE", "").strip()
    cookie_browser = os.getenv("YTDLP_COOKIES_FROM_BROWSER", "").strip()
    cookie_copy = None
    if cookie_file:
        cookie_path = Path(cookie_file).expanduser()
        if not cookie_path.is_absolute():
            cookie_path = Path(__file__).resolve().parent / cookie_path
        if not cookie_path.is_file():
            raise RuntimeError(
                f"YTDLP_COOKIES_FILE not found: {cookie_path}. "
                "Export a Netscape cookies.txt file or remove YTDLP_COOKIES_FILE."
            )
        fd, temp_cookie_path = tempfile.mkstemp(prefix="vidon-ytdlp-cookies-", suffix=".txt")
        os.close(fd)
        cookie_copy = Path(temp_cookie_path)
        try:
            shutil.copyfile(cookie_path, cookie_copy)
        except OSError:
            remove_cookie_copy(cookie_copy)
            raise
        options["cookiefile"] = str(cookie_copy)
    elif cookie_browser:
        browser_spec = tuple(cookie_browser.split(":"))
        options["cookiesfrombrowser"] = browser_spec

    if quality == "mp3":
        options["format"] = "ba/b"
        options["postprocessors"] = [{"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": "0"}]
        options.pop("merge_output_format", None)
    else:
        limit = f"[height<={int(quality)}]" if quality != "best" else ""
        options["format"] = f"bv*{limit}+ba/b{limit}"
        options["merge_output_format"] = "mkv"
    return cookie_copy


def download_error_message(error: Exception, *, youtube: bool = False) -> str:
    message = str(error)
    if youtube and is_youtube_access_blocked(error):
        return (
            "YouTube rejected this request from the hosted backend as a bot or with HTTP 403. This is a "
            "provider-side access restriction, and retrying this job will not fix it. Wait for the temporary "
            "cooldown or use a supported source."
        )
    if "failed to decrypt with dpapi" in message.lower():
        return (
            "Windows could not decrypt Edge's saved cookies (DPAPI). Close Edge and run the backend "
            "under the same Windows account. If this continues, export YouTube cookies in Netscape "
            "cookies.txt format, set YTDLP_COOKIES_FILE=YouTube-cookies.txt in backend/.env, clear "
            "YTDLP_COOKIES_FROM_BROWSER, and restart the backend. Keep the cookie file private."
        )
    return message


def is_youtube_access_blocked(error: Exception) -> bool:
    message = str(error).lower()
    return (
        "http error 403" in message
        or "sign in to confirm" in message
        or "not a bot" in message
    )


class CloudResolveRequest(BaseModel):
    provider: str  # "terabox" or "diskwala"
    url: HttpUrl


SOCIAL_HOSTS = {
    "instagram.com", "www.instagram.com", "m.instagram.com",
    "facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch",
    "snapchat.com", "www.snapchat.com", "story.snapchat.com",
}


TERABOX_HOSTS = {
    "terabox.com", "www.terabox.com", "1024terabox.com", "www.1024terabox.com",
    "teraboxapp.com", "www.teraboxapp.com", "terabox.app", "www.terabox.app",
    "freeterabox.com", "www.freeterabox.com", "4funbox.com", "www.4funbox.com",
    "mirrobox.com", "www.mirrobox.com", "nephobox.com", "www.nephobox.com",
    "tibibox.com", "www.tibibox.com", "terasharelink.com", "www.terasharelink.com",
}
DISKWALA_HOSTS = {"diskwala.com", "www.diskwala.com"}


def checked_cloud_url(provider: str, raw_url: str) -> str:
    parsed = urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or parsed.username or parsed.password:
        raise HTTPException(400, "Use a valid HTTPS share link without embedded credentials.")
    allowed = TERABOX_HOSTS if provider == "terabox" else DISKWALA_HOSTS if provider == "diskwala" else set()
    if not allowed or host not in allowed:
        raise HTTPException(400, f"That link is not a supported {provider.title()} share URL.")
    return raw_url


def _https_media_url(value):
    if not isinstance(value, str) or not value:
        return None
    parsed = urlparse(value)
    return value if parsed.scheme == "https" and parsed.hostname else None


@app.post("/api/cloud/resolve")
def resolve_cloud_share(req: CloudResolveRequest, request: Request):
    enforce_request_limit(client_ip(request))
    provider = req.provider.strip().lower()
    raw_url = checked_cloud_url(provider, str(req.url))
    if provider == "terabox":
        token = os.getenv("TERABOX_API_TOKEN", "").strip()
        endpoint = "https://tera-apiv2.teraboxapi.in/"
    elif provider == "diskwala":
        token = os.getenv("DISKWALA_API_TOKEN", "").strip()
        endpoint = "https://disk-api.apipanel.in/"
    else:
        raise HTTPException(400, "Provider must be terabox or diskwala.")
    if not token:
        env_name = "TERABOX_API_TOKEN" if provider == "terabox" else "DISKWALA_API_TOKEN"
        raise HTTPException(503, f"{env_name} is not configured on the backend. Add it to backend/.env and restart the server.")
    try:
        params: dict[str, str] = {"url": raw_url}
        response = requests.get(
            endpoint,
            params=params,
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
            timeout=(10, 60),
        )
        if response.status_code in (401, 403):
            raise HTTPException(502, f"{provider.title()} API token is invalid or its plan is inactive.")
        if response.status_code == 402:
            raise HTTPException(402, f"{provider.title()} API plan has insufficient balance or bandwidth.")
        if response.status_code == 429:
            raise HTTPException(429, f"{provider.title()} API request limit reached. Try again later.")
        if response.status_code in (404, 410):
            raise HTTPException(410, "The share link or its temporary media links have expired. Resolve the share link again.")
        response.raise_for_status()
        payload = response.json()
    except HTTPException:
        raise
    except requests.Timeout:
        raise HTTPException(504, f"{provider.title()} resolver timed out. Try again.")
    except requests.RequestException as exc:
        raise HTTPException(502, f"Could not contact {provider.title()} resolver: {exc}")
    except ValueError:
        raise HTTPException(502, f"{provider.title()} resolver returned an invalid response.")

    if isinstance(payload, dict):
        payload = payload.get("files", payload.get("data", [payload]))
    if not isinstance(payload, list):
        raise HTTPException(502, f"Unexpected {provider.title()} resolver response.")

    files = []
    for index, item in enumerate(payload):
        if not isinstance(item, dict):
            continue
        name = str(item.get("file_name") or item.get("name") or f"File {index + 1}")[:240]
        mime = str(item.get("file_type") or item.get("mime_type") or "")[:120]
        ext = str(item.get("extension") or Path(name).suffix.lstrip(".")).lower()
        is_video = mime.startswith("video/") or ext in {"mp4", "webm", "m4v", "mov", "mkv", "m3u8"}
        stream_url = _https_media_url(item.get("stream_url"))
        hls_url = _https_media_url(item.get("m3u8_url"))
        download_url = _https_media_url(item.get("download_url") or item.get("direct_link"))
        thumb_url = _https_media_url(item.get("thumb_url") or item.get("thumb"))
        files.append({
            "id": str(item.get("file_id") or item.get("fid") or index),
            "name": name,
            "mime_type": mime,
            "size": str(item.get("size") or ""),
            "size_bytes": item.get("sizebytes") if isinstance(item.get("sizebytes"), int) else None,
            "is_video": is_video,
            "stream_url": stream_url,
            "hls_url": hls_url,
            "download_url": download_url,
            "thumbnail_url": thumb_url,
            "quality": str(item.get("quality") or ""),
        })
    if not files:
        raise HTTPException(404, "No files were found in this share link.")
    return {"provider": provider, "count": len(files), "files": files}


def checked_social_url(raw_url: str) -> str:
    parsed = urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or host not in SOCIAL_HOSTS:
        raise HTTPException(400, "Use an HTTPS Instagram, Facebook or Snapchat Spotlight public URL.")
    if host in {"snapchat.com", "www.snapchat.com"} and not (
        parsed.path.startswith("/spotlight/")
        or parsed.path.startswith("/t/")
    ):
        raise HTTPException(400, "Only Snapchat Spotlight or public share links are supported.")
    if parsed.username or parsed.password:
        raise HTTPException(400, "URLs containing embedded credentials are not accepted.")
    return raw_url


def resolve_snapchat_media_url(raw_url: str) -> str:
    response = requests.get(
        raw_url,
        headers={"User-Agent": "Mozilla/5.0"},
        allow_redirects=True,
        timeout=(10, 30),
    )
    response.raise_for_status()

    for match in re.finditer(
        r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>(.*?)</script>',
        response.text,
        flags=re.I | re.S,
    ):
        try:
            payload = json.loads(match.group(1))
        except (json.JSONDecodeError, TypeError):
            continue

        candidates = payload if isinstance(payload, list) else [payload]
        for item in candidates:
            if not isinstance(item, dict):
                continue
            media_url = _https_media_url(item.get("contentUrl"))
            if media_url and (
                item.get("encodingFormat") == "video/mp4"
                or urlparse(media_url).path.lower().endswith(".mp4")
            ):
                return media_url

    raise RuntimeError(
        "This Snapchat link does not expose public video metadata. "
        "Use a public Spotlight link, or verify that the snap is not private or expired."
    )


@app.post("/api/playlist")
def playlist(req: PlaylistRequest, request: Request):
    ip = client_ip(request)
    enforce_request_limit(ip)
    enforce_youtube_cooldown(ip)
    host = urlparse(req.url).hostname or ""
    if host not in {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"}:
        raise HTTPException(400, "Paste a YouTube link starting with https://")
    try:
        with YoutubeDL({"extract_flat": "in_playlist", "quiet": True, "noplaylist": False}) as ydl:
            info = ydl.extract_info(req.url, download=False)
    except Exception as exc:
        if is_youtube_access_blocked(exc):
            set_youtube_cooldown(client_ip(request))
            raise HTTPException(502, download_error_message(exc, youtube=True))
        raise HTTPException(502, f"Could not load the YouTube playlist: {exc}")
    if not isinstance(info, dict):
        raise HTTPException(400, "No playlist found. Use a link that contains list=")
    entries = info.get("entries") or []
    if isinstance(entries, PagedList):
        entries = entries.getslice()
    if not entries:
        raise HTTPException(400, "No playlist found. Use a link that contains list=")
    videos = [
        {"id": v["id"], "title": v.get("title") or v["id"], "index": i, "duration": v.get("duration")}
        for i, v in enumerate(entries, 1) if v
    ]
    return {"title": info.get("title") or "Playlist", "videos": videos}


def run(job_id: str, job: dict, req: DownloadRequest, ip: str):
    folder = TEMP_ROOT / job_id
    for video in req.videos:
        state = job["videos"][video.id]
        with cooldown_lock:
            cooling_down = cooldowns.get(ip, 0) > time.monotonic()
        if cooling_down:
            state.update(
                status="Failed",
                error="A previous YouTube request was blocked by the provider. Wait for the one-hour cooldown before trying again.",
                retryable=False,
            )
            continue

        def hook(d, state=state):
            if d["status"] == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate")
                stream = "audio" if d["info_dict"].get("vcodec") == "none" else "video"
                percent = int(d.get("downloaded_bytes", 0) * 100 / total) if total else 0
                state.update(status=f"Downloading {stream}", percent=min(percent, 100))
            elif d["status"] == "finished":
                state.update(status="Processing", percent=100)

        options: Any = {
            "outtmpl": str(folder / f"{video.index:03d} - %(title).150B [%(height)sp].%(ext)s"),
            "progress_hooks": [hook], "noplaylist": True, "quiet": True, "retries": 10,
        }
        cookie_copy: Path | None = None
        try:
            folder.mkdir(parents=True, exist_ok=True)
            cookie_copy = apply_format(options, req.quality)
            state["status"] = "Starting"
            with YoutubeDL(options) as ydl:
                ydl.download([f"https://www.youtube.com/watch?v={video.id}"])
            candidates = sorted(
                (
                    path for path in folder.glob(f"{video.index:03d} - *")
                    if path.is_file() and path.suffix.lower() not in {".part", ".ytdl"}
                ),
                key=lambda path: path.stat().st_mtime,
                reverse=True,
            )
            if not candidates:
                raise RuntimeError("The provider did not return a downloadable media file.")
            job_files[(job_id, video.id)] = candidates[0]
            state.update(status="Done", percent=100)
        except Exception as e:
            blocked = is_youtube_access_blocked(e)
            if blocked:
                set_youtube_cooldown(ip)
            state.update(
                status="Failed",
                error=download_error_message(e, youtube=True),
                retryable=not blocked,
            )
        finally:
            remove_cookie_copy(cookie_copy)
    job["finished"] = True
    job["finished_at"] = time.time()
    with job_lock:
        job_clients.pop(job_id, None)


def run_social_download(job_id: str, raw_url: str, ip: str, quality: str | None = None):
    job = jobs[job_id]
    folder = TEMP_ROOT / job_id
    folder.mkdir(parents=True, exist_ok=True)
    output_template = str(folder / "%(title).100B.%(ext)s")

    def hook(data):
        state = job["videos"]["media"]
        if data.get("status") == "downloading":
            total = data.get("total_bytes") or data.get("total_bytes_estimate")
            downloaded = data.get("downloaded_bytes", 0)
            state.update(status="Downloading", percent=min(99, int(downloaded * 100 / total)) if total else 0)
        elif data.get("status") == "finished":
            state.update(status="Processing", percent=99)

    # Public, unauthenticated URLs only. No browser cookies, login sessions,
    # private-content access, DRM handling, or access-control bypasses.
    options: Any = {
        "format": "best[ext=mp4]/best",
        "outtmpl": output_template,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "retries": 2,
        "progress_hooks": [hook],
        "restrictfilenames": True,
    }
    cookie_copy: Path | None = None
    try:
        folder.mkdir(parents=True, exist_ok=True)
        if quality:
            cookie_copy = apply_format(options, quality)
        job["videos"]["media"].update(status="Checking public link", percent=0)
        download_url = raw_url
        host = (urlparse(raw_url).hostname or "").lower()
        if host.endswith("snapchat.com"):
            download_url = resolve_snapchat_media_url(raw_url)
            media_response = requests.get(download_url, headers={"User-Agent": "Mozilla/5.0"}, stream=True, timeout=(10, 60))
            media_response.raise_for_status()
            media_file = folder / "snapchat-video.mp4"
            downloaded = 0
            total = int(media_response.headers.get("Content-Length") or 0)
            with media_file.open("wb") as output:
                for chunk in media_response.iter_content(chunk_size=1024 * 256):
                    if not chunk:
                        continue
                    output.write(chunk)
                    downloaded += len(chunk)
                    if total:
                        job["videos"]["media"].update(
                            status="Downloading",
                            percent=min(99, int(downloaded * 100 / total)),
                        )
        else:
            with YoutubeDL(options) as ydl:
                ydl.download([download_url])
        candidates = sorted(folder.iterdir())
        media_file = next((p for p in candidates if p.is_file() and p.suffix.lower() not in {".part", ".ytdl"}), None)
        if not media_file:
            raise RuntimeError("The provider did not return a downloadable media file.")
        job_files[(job_id, "media")] = media_file.resolve()
        job["videos"]["media"].update(status="Done", percent=100)
    except Exception as exc:
        youtube_blocked = quality is not None and is_youtube_access_blocked(exc)
        if youtube_blocked:
            set_youtube_cooldown(ip)
        job["videos"]["media"].update(
            status="Failed",
            error=download_error_message(exc, youtube=quality is not None),
            retryable=not youtube_blocked,
        )
    finally:
        remove_cookie_copy(cookie_copy)
        job["finished"] = True
        job["finished_at"] = time.time()
        with job_lock:
            job_clients.pop(job_id, None)


@app.post("/api/download")
def download(req: DownloadRequest, request: Request):
    ip = client_ip(request)
    enforce_request_limit(ip)
    if req.quality not in {"best", "1080", "720", "mp3"}:
        raise HTTPException(400, "Unknown quality")
    if not req.videos:
        raise HTTPException(400, "Select at least one video.")
    job_id = uuid.uuid4().hex
    job = {
        "finished": False,
        "provider": "YouTube",
        "videos": {v.id: {"status": "Waiting", "percent": 0} for v in req.videos},
    }
    register_job(ip, job_id, job)
    threading.Thread(target=run, args=(job_id, job, req, ip), daemon=True).start()
    return {"job_id": job_id}


@app.post("/api/social/download")
def social_download(req: SocialDownloadRequest, request: Request):
    ip = client_ip(request)
    enforce_request_limit(ip)
    raw_url = checked_social_url(str(req.url))
    job_id = uuid.uuid4().hex
    provider = social_platform(raw_url)
    job = {
        "finished": False,
        "videos": {"media": {"status": "Queued", "percent": 0}},
        "provider": provider,
    }
    register_job(ip, job_id, job)
    threading.Thread(target=run_social_download, args=(job_id, raw_url, ip), daemon=True).start()
    return {"job_id": job_id}


@app.post("/api/youtube/download")
def youtube_download(req: YoutubeRequest, request: Request):
    ip = client_ip(request)
    enforce_request_limit(ip)
    enforce_youtube_cooldown(ip)
    raw_url = str(req.url)
    if (urlparse(raw_url).hostname or "") not in {"youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"}:
        raise HTTPException(400, "Paste a YouTube video link.")
    if req.quality not in {"best", "1080", "720", "mp3"}:
        raise HTTPException(400, "Unknown quality")
    job_id = uuid.uuid4().hex
    job = {
        "finished": False,
        "provider": "YouTube",
        "videos": {"media": {"status": "Queued", "percent": 0}},
    }
    register_job(ip, job_id, job)
    threading.Thread(target=run_social_download, args=(job_id, raw_url, ip, req.quality), daemon=True).start()
    return {"job_id": job_id}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found. The server may have restarted.")
    return {"finished": job["finished"], "videos": job["videos"]}


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/api/social/file/{job_id}")
def social_file(job_id: str):
    job = jobs.get(job_id)
    path = job_files.get((job_id, "media"))
    if not job or not job.get("finished") or not path:
        raise HTTPException(404, "Downloaded file is not ready or the download failed.")
    path = path.resolve()
    downloads_root = TEMP_ROOT.resolve()
    if downloads_root not in path.parents or not path.is_file():
        raise HTTPException(404, "File not found.")
    return FileResponse(
        path,
        filename=path.name,
        media_type="application/octet-stream",
        background=BackgroundTask(delete_download_file, path),
    )


@app.get("/api/download/file/{job_id}/{video_id}")
def playlist_file(job_id: str, video_id: str):
    job = jobs.get(job_id)
    path = job_files.get((job_id, video_id))
    if not job or not job.get("finished") or not path:
        raise HTTPException(404, "Downloaded file is not ready or has already been saved.")
    path = path.resolve()
    downloads_root = TEMP_ROOT.resolve()
    if downloads_root not in path.parents or not path.is_file():
        raise HTTPException(404, "File not found.")
    return FileResponse(
        path,
        filename=path.name,
        media_type="application/octet-stream",
        background=BackgroundTask(delete_download_file, path),
    )


@app.get("/api/social/stream/{job_id}")
def social_stream(job_id: str):
    job = jobs.get(job_id)
    path = job_files.get((job_id, "media"))
    if not job or not job.get("finished") or not path:
        raise HTTPException(404, "Downloaded file is not ready or the download failed.")
    path = path.resolve()
    downloads_root = TEMP_ROOT.resolve()
    if downloads_root not in path.parents or not path.is_file():
        raise HTTPException(404, "File not found.")
    media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return FileResponse(path, media_type=media_type, content_disposition_type="inline")


def delete_download_file(path: Path):
    path.unlink(missing_ok=True)
    with job_lock:
        for key, stored_path in list(job_files.items()):
            if stored_path == path:
                job_files.pop(key, None)
    try:
        path.parent.rmdir()
    except OSError:
        pass
