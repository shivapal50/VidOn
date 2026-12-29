import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type HlsInstance from "hls.js";
import {
  ArrowDownToLine, ArrowLeft, Check, ChevronDown, Clock3, Download, ExternalLink,
  Film, FolderDown, History, Home, Link2, ListVideo, Play, Settings, ShieldCheck,
  Video, X, Menu, Cloud, MonitorPlay
} from "lucide-react";
import { FaFacebook, FaInstagram, FaYoutube } from "react-icons/fa";
import { SiSnapchat } from "react-icons/si";

type VideoItem = { id: string; title: string; index: number; duration: number | null };
type Playlist = { title: string; videos: VideoItem[] };
type State = { status: string; percent: number; error?: string; retryable?: boolean };
type Job = { finished: boolean; videos: Record<string, State> };
type CloudFile = { id: string; name: string; mime_type: string; size: string; size_bytes: number | null; is_video: boolean; stream_url: string | null; hls_url: string | null; download_url: string | null; thumbnail_url: string | null; quality: string };
type CloudResult = { provider: string; count: number; files: CloudFile[] };
type Source = "Home" | "YouTube" | "Instagram" | "Snapchat" | "Facebook" | "Terabox" | "Diskwala" | "Watch Online" | "Downloads" | "Watch Later" | "History" | "Settings";

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(apiUrl(path), body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.detail ?? "Backend se connect nahi ho pa raha. Backend running hai?");
  return data;
}
const fmtTime = (s: number | null) => s ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "";
const isDirectVideo = (url: string) => /\.(mp4|webm|ogg|mov)(\?.*)?$/i.test(url);
function youtubeId(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    let id: string | null = null;
    if (host === "youtu.be") id = url.pathname.split("/")[1] ?? null;
    else if (["youtube.com", "m.youtube.com", "music.youtube.com"].includes(host)) {
      id = url.pathname === "/watch"
        ? url.searchParams.get("v")
        : url.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{11})/)?.[1] ?? null;
    }
    return id && /^[\w-]{11}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

const teraboxHosts = new Set([
  "terabox.com", "1024terabox.com", "teraboxapp.com", "terabox.app",
  "freeterabox.com", "4funbox.com", "mirrobox.com", "nephobox.com",
  "tibibox.com", "terasharelink.com",
]);
const socialHosts = new Set([
  "instagram.com", "m.instagram.com",
  "facebook.com", "m.facebook.com", "fb.watch",
  "snapchat.com", "story.snapchat.com",
]);

const sourceMeta: Record<string, { title: string; description: string; placeholder: string }> = {
  YouTube: { title: "YouTube downloader", description: "Choose a video or load a playlist.", placeholder: "Paste a YouTube video or playlist URL" },
  Instagram: { title: "Instagram downloader", description: "Add a public post or Reel link you are allowed to save.", placeholder: "Paste Instagram post or Reel URL" },
  Snapchat: { title: "Snapchat downloader", description: "Add a public Spotlight link you are allowed to save.", placeholder: "Paste Snapchat Spotlight URL" },
  Facebook: { title: "Facebook downloader", description: "Add a public video link you are allowed to save.", placeholder: "Paste Facebook video URL" },
  Terabox: { title: "Terabox online player", description: "Open a share link and stream supported media in your browser.", placeholder: "Paste Terabox share link" },
  Diskwala: { title: "Diskwala online player", description: "Open a share link and stream supported media in your browser.", placeholder: "Paste Diskwala share link" },
};

function BrandIcon({ source }: { source: string }) {
  if (source === "YouTube") return <FaYoutube />;
  if (source === "Instagram") return <FaInstagram />;
  if (source === "Facebook") return <FaFacebook />;
  if (source === "Snapchat") return <SiSnapchat />;
  if (source === "Terabox") return <Cloud />;
  if (source === "Diskwala") return <FolderDown />;
  return <Link2 />;
}

type Saved = { source: string; url: string; playlist?: boolean };
const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? (import.meta.env.DEV ? "" : "https://vidon-api.onrender.com")).replace(/\/+$/, "");
const apiUrl = (path: string) => `${API_BASE_URL}${path}`;

function load<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback; } catch { return fallback; }
}
function store(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

export default function App() {
  const [active, setActive] = useState<Source>("Home");
  const [url, setUrl] = useState("");
  const [ytMode, setYtMode] = useState<"video" | "playlist">("video");
  const [playlist, setPlaylist] = useState<Playlist | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [quality, setQuality] = useState<string>(() => load("vidon-quality", "best"));
  const [jobId, setJobId] = useState("");
  const [media, setMedia] = useState<{ id: string; source: string; url: string } | null>(null);
  const [mediaData, setMediaData] = useState<Job | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [playerUrl, setPlayerUrl] = useState("");
  const [playbackError, setPlaybackError] = useState("");
  const [cloudFiles, setCloudFiles] = useState<CloudFile[]>([]);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudTitle, setCloudTitle] = useState("");
  const cloudVideoRef = useRef<HTMLVideoElement>(null);
  const watchVideoRef = useRef<HTMLVideoElement>(null);
  const [mobileNav, setMobileNav] = useState(false);
  const [dark, setDark] = useState(() => load("vidon-theme", true));
  const [history, setHistory] = useState<Saved[]>(() => load("vidon-history", []));
  const [later, setLater] = useState<Saved[]>(() => load("vidon-later", []));
  useEffect(() => { document.documentElement.dataset.theme = dark ? "dark" : "light"; store("vidon-theme", dark); }, [dark]);
  useEffect(() => store("vidon-history", history), [history]);
  useEffect(() => store("vidon-later", later), [later]);
  useEffect(() => store("vidon-quality", quality), [quality]);
  const current = (): Saved => ({ source: active, url: url.trim(), playlist: active === "YouTube" && ytMode === "playlist" });
  const addTo = (list: Saved[], item: Saved) => [item, ...list.filter(x => x.url !== item.url)].slice(0, 30);
  function openSaved(x: Saved) {
    navigate(x.source as Source); setUrl(x.url);
    if (x.source === "YouTube") setYtMode(x.playlist ? "playlist" : "video");
  }
  const [format, setFormat] = useState("best");
  const busy = starting || (!!jobId && !job?.finished);
  const mediaBusy = !!media && !mediaData?.finished;

  useEffect(() => {
    const video = active === "Watch Online" ? watchVideoRef.current : cloudVideoRef.current;
    if (!video || !playerUrl || !/\.m3u8(?:$|\?)/i.test(playerUrl)) return;
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = playerUrl;
      return;
    }
    let hls: HlsInstance | undefined;
    let disposed = false;
    import("hls.js").then(({ default: Hls }) => {
      if (disposed) return;
      if (!Hls.isSupported()) {
        setPlaybackError("This browser does not support HLS playback.");
        return;
      }
      hls = new Hls();
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) setPlaybackError("This HLS stream could not be played. Check that the link is public and supports cross-origin playback.");
      });
      hls.loadSource(playerUrl);
      hls.attachMedia(video);
    }).catch(() => setPlaybackError("The HLS playback module could not be loaded."));
    return () => {
      disposed = true;
      hls?.destroy();
    };
  }, [playerUrl, active]);

  function watchJob(id: string, onData: (j: Job) => void, onLost: (message: string) => void) {
    let timer: number; let stopped = false;
    const poll = async () => {
      try {
        const next = await api<Job>(`/api/jobs/${id}`);
        if (stopped) return;
        onData(next);
        if (!next.finished) timer = window.setTimeout(poll, 1000);
      } catch (e) {
        if (stopped) return;
        const message = (e as Error).message;
        if (message.startsWith("Job not found")) onLost(message);
        else timer = window.setTimeout(poll, 3000);
      }
    };
    poll(); return () => { stopped = true; clearTimeout(timer); };
  }

  useEffect(() => {
    if (!jobId) return;
    return watchJob(jobId, next => setJob(old => ({ ...next, videos: { ...old?.videos, ...next.videos } })), message => { setJobId(""); setJob(null); setError(message); });
  }, [jobId]);

  useEffect(() => {
    if (!media) return;
    return watchJob(media.id, setMediaData, message => { setMedia(null); setError(message); });
  }, [media]);

  useEffect(() => {
    if (active !== "Watch Online" || media?.source !== "Watch Online" || !mediaData?.finished) return;
    const state = mediaData.videos.media;
    if (state?.status === "Done") {
      setPlayerUrl(apiUrl(`/api/social/stream/${media.id}`));
      setNotice("Video is ready. Press play to start.");
    } else if (state?.status === "Failed") {
      setError(state.error ?? "Could not load this public video.");
    }
  }, [active, media, mediaData]);

  async function startMedia(source: string, link: string) {
    setStarting(true); setError("");
    try {
      const { job_id } = await api<{ job_id: string }>(source === "YouTube" ? "/api/youtube/download" : "/api/social/download", source === "YouTube" ? { url: link, quality: format } : { url: link });
      setMediaData(null); setMedia({ id: job_id, source, url: link });
      setStarting(false);
      return true;
    } catch (e) { setError((e as Error).message); }
    setStarting(false);
    return false;
  }

  function navigate(next: Source) {
    setActive(next); setMobileNav(false); setError(""); setNotice(""); setPlaybackError(""); setPlayerUrl(""); setUrl(""); setCloudFiles([]); setCloudTitle("");
  }

  async function loadPlaylist(e: FormEvent) {
    e.preventDefault(); setHistory(h => addTo(h, current())); setLoading(true); setError(""); setNotice(""); setPlaylist(null); setJob(null); setJobId("");
    try {
      const data = await api<Playlist>("/api/playlist", { url: url.trim() });
      setPlaylist(data); setPicked(new Set(data.videos.map(v => v.id)));
    } catch (e) { setError((e as Error).message); }
    setLoading(false);
  }

  async function startDownload(retry = false) {
    if (!playlist) return;
    const videos = playlist.videos.filter(v => retry
      ? job?.videos[v.id]?.status === "Failed" && job?.videos[v.id]?.retryable !== false
      : picked.has(v.id));
    setStarting(true); setError("");
    try {
      const { job_id } = await api<{ job_id: string }>("/api/download", { playlist: playlist.title, quality, videos });
      setJob(old => retry && old ? { ...old, finished: false } : null);
      setJobId(job_id);
    } catch (e) { setError((e as Error).message); }
    setStarting(false);
  }

  async function resolveCloudShare(provider: "terabox" | "diskwala", shareUrl: string) {
    setCloudLoading(true);
    setCloudFiles([]);
    setPlayerUrl("");
    setPlaybackError("");
    try {
      const result = await api<CloudResult>("/api/cloud/resolve", { provider, url: shareUrl });
      setCloudFiles(result.files);
      setCloudTitle(`${result.count} file${result.count === 1 ? "" : "s"} found`);
      const firstPlayable = result.files.find(file => file.is_video && (file.stream_url || file.hls_url));
      if (firstPlayable) setPlayerUrl(firstPlayable.stream_url || firstPlayable.hls_url || "");
      setNotice(`${result.count} file${result.count === 1 ? "" : "s"} loaded. Choose a video to stream.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCloudLoading(false);
    }
  }

  async function submitSource(e: FormEvent) {
    e.preventDefault();
    setHistory(h => addTo(h, current()));
    setError(""); setNotice(""); setPlaybackError("");
    if (active === "Watch Online") {
      try {
        const mediaUrl = new URL(url.trim());
        if (mediaUrl.protocol !== "http:" && mediaUrl.protocol !== "https:") {
          throw new Error("Use a valid HTTP or HTTPS video URL.");
        }
        const host = mediaUrl.hostname.toLowerCase().replace(/^www\./, "");
        setPlayerUrl("");
        setPlaybackError("");
        setCloudFiles([]);
        setCloudTitle("");
        if (teraboxHosts.has(host)) {
          await resolveCloudShare("terabox", mediaUrl.href);
          return;
        }
        if (host === "diskwala.com") {
          await resolveCloudShare("diskwala", mediaUrl.href);
          return;
        }
        if (socialHosts.has(host)) {
          const started = await startMedia("Watch Online", mediaUrl.href);
          if (started) setNotice("Preparing public video. It will play here when ready.");
          return;
        }
        const videoId = youtubeId(mediaUrl.href);
        if (videoId) {
          setPlayerUrl(`https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1`);
          setNotice("YouTube player loaded.");
        } else {
          setPlayerUrl(mediaUrl.href);
          setNotice("Video link loaded. Press play to start streaming.");
        }
      } catch {
        setError("Enter a valid HTTP or HTTPS video URL.");
      }
      return;
    }
    if (active === "Terabox" || active === "Diskwala") {
      await resolveCloudShare(active === "Terabox" ? "terabox" : "diskwala", url.trim());
      return;
    }
    if (active === "Instagram" || active === "Facebook" || active === "Snapchat") {
      await startMedia(active, url.trim());
      return;
    }
    if (active === "YouTube") {
      if (ytMode === "playlist") { void loadPlaylist(e); return; }
      const id = youtubeId(url.trim());
      if (id) { setPlayerUrl(`https://www.youtube-nocookie.com/embed/${id}`); setNotice("Video preview loaded. Download is available only where the backend and source permit it."); }
      else setError("Please enter a valid YouTube video URL.");
      return;
    }
    setNotice(`${active} page is ready. A provider-specific backend endpoint is not connected yet, so this button will not pretend to download the video.`);
  }

  const navItems: { name: Source; icon: ReactNode }[] = [
    { name: "Home", icon: <Home /> }, { name: "YouTube", icon: <FaYoutube /> },
    { name: "Instagram", icon: <FaInstagram /> }, { name: "Snapchat", icon: <SiSnapchat /> },
    { name: "Facebook", icon: <FaFacebook /> }, { name: "Terabox", icon: <Cloud /> },
    { name: "Diskwala", icon: <FolderDown /> }, { name: "Downloads", icon: <Download /> },
    { name: "Watch Later", icon: <Clock3 /> }, { name: "History", icon: <History /> },
    { name: "Settings", icon: <Settings /> },
  ];
  const sources = ["YouTube", "Instagram", "Snapchat", "Facebook", "Terabox", "Diskwala"];
  const isCloud = active === "Terabox" || active === "Diskwala";
  const isPlatform = sources.includes(active);

  return <div className="app-shell">
    <aside className={`sidebar ${mobileNav ? "open" : ""}`}>
      <button className="brand" onClick={() => navigate("Home")}><span className="brand-mark"><img src="/favicon.png" alt="" /></span><span><b>VidOn</b><small>Download · Stream · Enjoy</small></span></button>
      <div className="nav-caption">WORKSPACE</div>
      <nav>{navItems.map(n => <button key={n.name} className={`nav-item ${active === n.name ? "selected" : ""}`} onClick={() => navigate(n.name)}>{n.icon}<span>{n.name}</span></button>)}</nav>
      <div className="side-note"><ShieldCheck /><b>Your video space</b><p>Keep links and media you have permission to access in one place.</p></div>
      <div className="side-bottom">Made for simple video workflows</div>
    </aside>
    {mobileNav && <button className="nav-scrim" aria-label="Close navigation" onClick={() => setMobileNav(false)} />}
    <main className="main-area">
      <header className="topbar"><button className="mobile-menu" onClick={() => setMobileNav(!mobileNav)}><Menu /></button><div className="crumb">Workspace <span>/</span> {active}</div><div className="top-actions"><span className="status-dot" /> Ready <span className="avatar">V</span></div><button className="theme-toggle" onClick={() => setDark(!dark)}>{dark ? "Light theme" : "Dark theme"}</button></header>

      {active === "Home" ? <>
        <section className="welcome"><div><div className="eyebrow">YOUR VIDEO WORKSPACE</div><h1>Download or stream videos<br /><em>you’re allowed to access.</em></h1><p>Use VidOn to download supported public video links or stream media online. Only access content you own or have permission to use.</p></div><div className="welcome-art"><MonitorPlay /></div></section>
        <section className="section-head"><div><div className="eyebrow">SOURCES</div><h2>Choose where to start</h2></div></section>
        <section className="source-grid">{sources.map(s => <button className="source-card" key={s} onClick={() => navigate(s as Source)}><span className={`source-icon ${s.toLowerCase()}`}><BrandIcon source={s} /></span><span className="source-text"><b>{s}</b><small>{s === "YouTube" ? "Video or playlist" : s === "Terabox" || s === "Diskwala" ? "Online streaming" : "Video link"}</small></span><ArrowLeft className="card-arrow" /></button>)}</section>
        <section className="home-lower"><div className="simple-card"><span className="simple-icon"><Link2 /></span><div><h3>Paste a link to get started</h3><p>Select a source above, then add its video or share link.</p></div></div><button className="simple-card watch-online-card" onClick={() => navigate("Watch Online")}><span className="simple-icon"><Play /></span><span><b>Watch online</b><small>Play a direct video or HLS link.</small></span><ArrowLeft className="card-arrow" /></button></section>
        <section className="section-head"><div><h2>One place for supported video links</h2><p className="integration-note">VidOn brings playlist downloads, public social video links, and supported online streams into one workspace. Available formats depend on each provider. Respect copyright, account access, and provider terms.</p></div></section>
      </> : isPlatform ? <>
        <section className="page-intro"><button className="back-link" onClick={() => navigate("Home")}><ArrowLeft size={16} /> All sources</button><div className="platform-title"><span className={`source-icon large ${active.toLowerCase()}`}><BrandIcon source={active} /></span><div><div className="eyebrow">VIDON / {active.toUpperCase()}</div><h1>{sourceMeta[active as keyof typeof sourceMeta].title}</h1><p>{sourceMeta[active as keyof typeof sourceMeta].description}</p></div></div></section>
        {active === "YouTube" && <div className="mode-switch"><button className={ytMode === "video" ? "active" : ""} onClick={() => { setYtMode("video"); setPlaylist(null); setError(""); }}> <Video size={17} /> Video</button><button className={ytMode === "playlist" ? "active" : ""} onClick={() => { setYtMode("playlist"); setPlaylist(null); setError(""); }}> <ListVideo size={17} /> Playlist</button></div>}
        <section className="work-card"><div className="work-card-head"><div><h2>{active === "YouTube" ? (ytMode === "video" ? "YouTube video" : "YouTube playlist") : `${active} video link`}</h2><p>{active === "YouTube" ? (ytMode === "video" ? "Preview a supported video link." : "Load the playlist, select videos and choose quality.") : "Paste a public link for content you are authorized to access."}</p></div><span className="secure-label"><ShieldCheck size={15} /> Public links only</span></div>
          <form className="source-form" onSubmit={submitSource}><div className="url-field"><Link2 size={18} /><input value={url} onChange={e => setUrl(e.target.value)} placeholder={active === "YouTube" && ytMode === "playlist" ? "Paste YouTube playlist URL" : sourceMeta[active as keyof typeof sourceMeta].placeholder} required /></div><button className="primary" disabled={loading || starting || (active === "YouTube" ? ytMode === "playlist" && busy : mediaBusy)}>{loading ? "Loading…" : active === "YouTube" && ytMode === "playlist" ? <><ListVideo size={17} /> Load playlist</> : active === "YouTube" ? <><Play size={17} /> Preview video</> : <><ArrowDownToLine size={17} /> Continue</>}</button></form>
          {error && <p className="feedback error"><X size={15} /> {error}</p>}{notice && <p className="feedback info">{notice}</p>}
          {active === "YouTube" && ytMode === "video" && youtubeId(url.trim()) && <div className="settings-list"><label>Format<select value={format} onChange={e => setFormat(e.target.value)}><option value="best">Best video</option><option value="1080">1080p</option><option value="720">720p</option><option value="mp3">MP3 (audio only)</option></select></label><button className="primary small" onClick={() => startMedia("YouTube", url.trim())} disabled={starting || mediaBusy}><Download size={14} /> Download</button></div>}
          {media && media.source === active && <div className="download-status"><b>{mediaData?.videos.media?.status ?? "Queued"}</b><progress max={100} value={mediaData?.videos.media?.percent ?? 0} />{mediaData?.videos.media?.error && <p className="feedback error">{mediaData.videos.media.error}</p>}{mediaData?.videos.media?.status === "Failed" && mediaData.videos.media.retryable !== false && <button className="primary small" onClick={() => startMedia(media.source, media.url)} disabled={starting}>Retry</button>}{mediaData?.finished && mediaData.videos.media?.status === "Done" && <a className="primary small" href={apiUrl(`/api/social/file/${media.id}`)}><Download size={16} /> Save to device</a>}</div>}
          {url.trim() && <button className="secondary small" onClick={() => setLater(l => addTo(l, current()))}>{later.some(x => x.url === url.trim()) ? "Saved to Watch Later" : "Watch later"}</button>}
        </section>
        {active === "YouTube" && ytMode === "playlist" && <section className="work-card playlist-results"><div className="work-card-head"><div><h2>Playlist videos</h2><p>{playlist ? `${playlist.videos.length} videos found` : "Your loaded playlist will appear here."}</p></div>{playlist && <span className="secure-label"><Check size={15} /> Loaded</span>}</div>
          {playlist ? <><div className="loaded-title"><b>{playlist.title}</b><span>{picked.size} selected</span></div><div className="playlist-controls"><label><input type="checkbox" checked={picked.size === playlist.videos.length} onChange={e => setPicked(new Set(e.target.checked ? playlist.videos.map(v => v.id) : []))} /> Select all</label><select value={quality} disabled={busy} onChange={e => setQuality(e.target.value)}><option value="best">Best quality</option><option value="1080">Up to 1080p</option><option value="720">Up to 720p</option><option value="mp3">MP3 (audio only)</option></select><button className="primary small" onClick={() => startDownload()} disabled={busy || !picked.size}>{starting ? "Starting…" : `Download ${picked.size}`}</button></div><ul className="video-list">{playlist.videos.map(v => { const st = job?.videos[v.id]; return <li key={v.id}><label><input type="checkbox" checked={picked.has(v.id)} disabled={busy} onChange={() => { const next = new Set(picked); next.has(v.id) ? next.delete(v.id) : next.add(v.id); setPicked(next); }} /><span className="video-name">{String(v.index).padStart(2, "0")} · {v.title}</span><small>{st?.status ?? fmtTime(v.duration)}</small></label>{st && <progress max={100} value={st.percent} />}{st?.error && <small className="error">{st.error}</small>}{st?.status === "Done" && <a className="primary small" href={apiUrl(`/api/download/file/${jobId}/${encodeURIComponent(v.id)}`)}><Download size={14} /> Save to device</a>}</li>; })}</ul>{job?.finished && Object.values(job.videos).some(x => x.status === "Failed" && x.retryable !== false) && <button className="primary small" onClick={() => startDownload(true)} disabled={busy}>Retry {Object.values(job.videos).filter(x => x.status === "Failed" && x.retryable !== false).length} failed</button>}{job?.finished && <p className="feedback success"><Check size={15} /> Finished — choose Save to device for each video. Files are removed from the server after download or within 24 hours.</p>}</> : <div className="empty-state"><ListVideo /><b>No playlist loaded</b><p>Paste a YouTube playlist URL above to see its videos here.</p></div>}
        </section>}
        {active === "YouTube" && ytMode === "video" && playerUrl && <section className="work-card"><div className="work-card-head"><div><h2>Video preview</h2><p>Playback uses the source's supported embed.</p></div></div><div className="video-preview">{playerUrl.startsWith("https://www.youtube-nocookie.com") ? <iframe src={playerUrl} title="YouTube video preview" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowFullScreen /> : <video controls src={playerUrl} />}</div></section>}
      </> : isCloud ? <>
        <section className="page-intro"><button className="back-link" onClick={() => navigate("Home")}><ArrowLeft size={16} /> All sources</button><div className="platform-title"><span className={`source-icon large ${active.toLowerCase()}`}><BrandIcon source={active} /></span><div><div className="eyebrow">VIDON / ONLINE PLAYER</div><h1>{sourceMeta[active as keyof typeof sourceMeta].title}</h1><p>{sourceMeta[active as keyof typeof sourceMeta].description}</p></div></div></section>
        <section className="work-card"><div className="work-card-head"><div><h2>Stream a shared video</h2><p>Paste a direct media URL or a provider share link.</p></div><span className="secure-label"><MonitorPlay size={15} /> Streaming</span></div><form className="source-form" onSubmit={submitSource}><div className="url-field"><Link2 size={18} /><input value={url} onChange={e => setUrl(e.target.value)} placeholder={sourceMeta[active as keyof typeof sourceMeta].placeholder} required /></div><button className="primary" disabled={cloudLoading || !url.trim()}>{cloudLoading ? "Loading files…" : <><Play size={17} /> Load share</>}</button></form>{notice && <p className="feedback info">{notice}</p>}{error && <p className="feedback error">{error}</p>}{cloudFiles.length > 0 && <><div className="loaded-title"><b>Shared files</b><span>{cloudTitle}</span></div><div className="cloud-file-list">{cloudFiles.map(file => <div className="cloud-file" key={`${file.id}-${file.name}`}><div className="cloud-file-info"><span className="cloud-file-icon">{file.is_video ? <Video size={17} /> : <Film size={17} />}</span><div><b>{file.name}</b><small>{file.size || file.mime_type || "Shared file"}{file.quality ? ` · ${file.quality}p` : ""}</small></div></div><div className="cloud-file-actions">{file.is_video && (file.stream_url || file.hls_url) && <button className="secondary small" onClick={() => setPlayerUrl(file.stream_url || file.hls_url || "")}><Play size={14} /> Stream</button>}{file.download_url && <a className="primary small" href={file.download_url} target="_blank" rel="noreferrer"><Download size={14} /> Download</a>}</div></div>)}</div></>}<div className="streaming-panel">{playerUrl ? <video ref={cloudVideoRef} controls autoPlay src={/\.m3u8(?:$|\?)/i.test(playerUrl) ? undefined : playerUrl} playsInline /> : <div className="empty-state"><MonitorPlay /><b>Your streaming window</b><p>Load a share link, then select a supported video file to play it here.</p></div>}</div><p className="integration-note">Share-link resolution uses your configured provider API credentials. Temporary stream and download links can expire; reload the share link to refresh them.</p></section>
      </> : active === "Watch Online" ? <>
        <section className="page-intro"><button className="back-link" onClick={() => navigate("Home")}><ArrowLeft size={16} /> All sources</button><div className="platform-title"><span className="source-icon large"><MonitorPlay /></span><div><div className="eyebrow">VIDON / PLAYER</div><h1>Watch online</h1><p>Play YouTube, public Instagram/Facebook/Snapchat, TeraBox/DiskWala shares, or direct video links.</p></div></div></section>
        <section className="work-card"><div className="work-card-head"><div><h2>Play a video link</h2><p>Paste a YouTube video link or direct media URL.</p></div><span className="secure-label"><MonitorPlay size={15} /> Browser playback</span></div>
          <form className="source-form" onSubmit={submitSource}><div className="url-field"><Link2 size={18} /><input type="url" value={url} onChange={e => setUrl(e.target.value)} placeholder="YouTube, social, TeraBox, DiskWala or direct video URL" required /></div><button className="primary" disabled={!url.trim() || starting || cloudLoading}>{starting ? "Preparing…" : cloudLoading ? "Loading share…" : <><Play size={17} /> Play video</>}</button></form>
          {error && <p className="feedback error"><X size={15} /> {error}</p>}{notice && <p className="feedback info">{notice}</p>}
          {media?.source === "Watch Online" && mediaData?.videos.media && <div className="download-status"><b>{mediaData.videos.media.status}</b><progress max={100} value={mediaData.videos.media.percent} />{mediaData.videos.media.error && <p className="feedback error">{mediaData.videos.media.error}</p>}{mediaData.videos.media.status === "Failed" && <button className="primary small" onClick={() => startMedia("Watch Online", media.url)} disabled={starting}>Retry</button>}{mediaData.videos.media.status === "Done" && <a className="primary small" href={apiUrl(`/api/social/file/${media.id}`)}><Download size={16} /> Save to device</a>}</div>}
          {cloudFiles.length > 0 && <div className="cloud-file-list">{cloudFiles.filter(file => file.is_video).map(file => <div className="cloud-file" key={`${file.id}-${file.name}`}><div className="cloud-file-info"><span className="cloud-file-icon"><Video size={17} /></span><div><b>{file.name}</b><small>{file.size || file.mime_type || "Video"}{file.quality ? ` · ${file.quality}p` : ""}</small></div></div><div className="cloud-file-actions">{(file.stream_url || file.hls_url) && <button className="secondary small" onClick={() => { setPlaybackError(""); setPlayerUrl(file.stream_url || file.hls_url || ""); }}><Play size={14} /> Stream</button>}</div></div>)}</div>}
          {playerUrl && <div className="watch-player">{playerUrl.startsWith("https://www.youtube-nocookie.com/embed/") ? <iframe src={playerUrl} title="YouTube video player" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowFullScreen /> : <video ref={watchVideoRef} controls autoPlay playsInline src={/\.m3u8(?:$|\?)/i.test(playerUrl) ? undefined : playerUrl} onError={() => setPlaybackError("Could not play this URL. It may be private, expired, or blocked by the provider/browser.")} />}<p className="integration-note">{playbackError || "If playback does not start, the link may require access credentials, have expired, or block browser streaming."}</p></div>}
          {url.trim() && <button className="secondary small watch-later-action" onClick={() => setLater(l => addTo(l, current()))}>{later.some(x => x.url === url.trim()) ? "Saved to Watch Later" : "Watch later"}</button>}
        </section>
      </> : <section className="work-card"><div className="work-card-head"><div><h2>{active}</h2></div></div>
        {active === "Settings" && <div className="settings-list">
          <label>Theme<select value={dark ? "dark" : "light"} onChange={e => setDark(e.target.value === "dark")}><option value="dark">Dark</option><option value="light">Light</option></select></label>
          <label>Playlist quality<select value={quality} onChange={e => setQuality(e.target.value)}><option value="best">Best quality</option><option value="1080">Up to 1080p</option><option value="720">Up to 720p</option><option value="mp3">MP3 (audio only)</option></select></label>
          <button className="secondary small" onClick={() => { setHistory([]); setLater([]); }}>Clear history and watch later</button>
        </div>}
        {active === "Downloads" && <div className="settings-list">
          {playlist && <button className="secondary small" onClick={() => { navigate("YouTube"); setYtMode("playlist"); }}>{playlist.title}: {Object.values(job?.videos ?? {}).filter(x => x.status === "Done").length} done, {busy ? "downloading" : "idle"}</button>}
          {media && <button className="secondary small" onClick={() => navigate(media.source as Source)}>{media.source}: {mediaData?.videos.media?.status ?? "Queued"}</button>}
          {!playlist && !media && <p>No downloads in this session.</p>}
        </div>}
        {(active === "History" || active === "Watch Later") && <div className="settings-list">
          {(active === "History" ? history : later).map(x => <button className="secondary small" key={x.url} onClick={() => openSaved(x)}>{x.source}: {x.url}</button>)}
          {!(active === "History" ? history : later).length && <p>Nothing here yet.</p>}
        </div>}
      </section>}
      <footer className="footer-note">Only access media you have permission to use. Your IP is temporarily used for request throttling and the YouTube 403 cooldown.</footer>
    </main>
  </div>;
}
