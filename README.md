# VidOn – TeraBox & DiskWala integration

## Cloud share resolver

The backend now exposes `POST /api/cloud/resolve` with `{ "provider": "terabox" | "diskwala", "url": "https://..." }`. It validates the share-link host, calls the provider resolver from the server (never from the browser), and returns a list of files with available stream/HLS/download URLs. The frontend renders the returned files, plays supported video streams, and provides download links.

### Configure credentials

1. Create/use API credentials from the relevant service dashboard. TeraBox and DiskWala use separate API tokens and separate plans/limits.
2. Copy `backend/.env.example` to `backend/.env` and fill `TERABOX_API_TOKEN` and `DISKWALA_API_TOKEN`. Never commit `.env` or paste tokens into chat.
3. Install backend requirements and start FastAPI.

Install `python -m pip install -r requirements.txt`. The backend automatically loads `backend/.env` using `python-dotenv`. Alternatively, set `$env:TERABOX_API_TOKEN="..."` and `$env:DISKWALA_API_TOKEN="..."` in PowerShell for the current terminal.

### API usage

`POST /api/cloud/resolve` accepts only HTTPS TeraBox/DiskWala share URLs. Response files include `stream_url`, `hls_url`, and `download_url` where available. Temporary links expire; submit the share link again to refresh them.

### Notes

- The integration uses APIPANEL.IN's separate TeraBox and DiskWala resolver services. Their API tokens, plans, request quotas, and bandwidth are separate.
- Do not hard-code tokens or expose them to frontend code.
- Only stream/download files you own or have permission to access. Provider links and API terms apply.
- HLS playback support depends on browser support. The UI uses hls.js for M3U8 playback in browsers that do not support HLS natively.
- A successful local build and live provider request require configured tokens and network access; this package has not been tested against a live account.

### YouTube cookies

Most public YouTube videos do not need browser cookies. The backend no longer forces Brave to open for every MP3 download.

If YouTube requires authentication or returns an age-restricted/bot-check error:

1. Export YouTube cookies from a browser in Netscape `cookies.txt` format.
2. Put the file in `backend/` or anywhere accessible by the backend.
3. Set `YTDLP_COOKIES_FILE=backend/cookies.txt` in `backend/.env`, using a path relative to `backend/` or an absolute path.

Do not install a personal cookie file on the public Render service: its download API is unauthenticated, so all visitors would make requests using the same signed-in account. Render may still be blocked by YouTube even when cookies are configured. Keep personal cookies local and private.

Alternatively, set `YTDLP_COOKIES_FROM_BROWSER=brave`, `chrome`, `edge`, `firefox`, or another supported browser. Close the browser first on Windows and run the backend under the same Windows account. If yt-dlp reports `Failed to decrypt with DPAPI`, export YouTube cookies in Netscape `cookies.txt` format, set `YTDLP_COOKIES_FILE=YouTube-cookies.txt` (relative to `backend/`), and clear `YTDLP_COOKIES_FROM_BROWSER`. Restart the backend after changing `.env`. Cookie files contain login credentials; keep them private and do not commit them or `.env`.

### YouTube HTTP 403 (PO-token provider)

If yt-dlp reports `HTTP Error 403: Forbidden` or YouTube's bot-check while downloading public videos, the hosted service may be blocked by YouTube's provider-side or IP restrictions. VidOn reports this as a non-retryable job failure and applies a temporary per-IP cooldown; repeated retries will not bypass the block. The hosted backend cannot guarantee YouTube downloads. Use only supported sources and content you are authorized to access.

Install the matching plugin into the backend virtual environment:

```powershell
& '.\backend\.venv\Scripts\python.exe' -m pip install -r .\backend\requirements.txt
```

In a separate PowerShell window, install and start the provider's local HTTP server (Node.js 22+ and Git required). Keep it running while downloading:

```powershell
git clone --single-branch --branch 2.0.2 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git "$env:USERPROFILE\bgutil-ytdlp-pot-provider"
Set-Location "$env:USERPROFILE\bgutil-ytdlp-pot-provider\server"
npm ci
npm audit fix
npx tsc
node build\main.js
```

The server listens on localhost port 4416 by default. Keep it bound to localhost; it is unauthenticated. The provider's current transitive dependency tree still reports four moderate FTP/proxy advisories after `npm audit fix`, so do not expose this service to other machines. Restart the backend after installing the plugin. The local provider does not guarantee that YouTube will allow requests, and cookie files must remain private.

### Public deployment (Vercel + Render)

The project has no custom domain configured. Vercel can provide a temporary `*.vercel.app` URL; add a custom domain later if desired. The React app must be deployed separately from the API:

1. Push the project to a private GitHub repository. The root `.gitignore` and `.dockerignore` exclude `backend/.env`, `backend/YouTube-cookies.txt`, local downloads, and virtual environments. Check that no secrets or cookie files are tracked before pushing; never put YouTube cookies or resolver API tokens in frontend environment variables.
2. In Vercel, import the repository and set **Root Directory** to `frontend`. Use `npm run build` and `dist` as the output directory.
3. In Render, create a Blueprint from the repository using `render.yaml`. The Docker image runs the FastAPI API and the PO-token provider together. The blueprint uses a Free web service and temporary `/tmp` storage; free services can sleep, restart, and lose files. Users should save completed downloads promptly.
4. The frontend defaults to `https://vidon-api.onrender.com` for production builds; local Vite development continues to use its `/api` proxy. If your Render service has a different URL, set Vercel's `VITE_API_BASE_URL` to that HTTPS URL and redeploy the frontend. Render allows `*.vercel.app` origins by default; for a custom frontend domain, set `VIDON_CORS_ORIGINS` to its exact HTTPS origin and redeploy the API.
5. Test playlist listing, a small authorized download, browser saving, the `/health` endpoint, and the one-hour per-IP YouTube 403 cooldown before sharing the URL. The API permits up to 10 start/resolve requests per IP per minute, one active job per IP, and four active jobs globally; it does not impose a daily download quota. A saved file is removed after the browser download completes, or after 24 hours if it is not saved. Cooldown state is in memory and resets when the free service restarts.

The API is public and does not have user accounts. These request and concurrency controls reduce accidental overload but are not strong protection against deliberate abuse. Do not configure a personal YouTube cookie file or personal resolver tokens on a public instance unless you understand that submitted requests may consume those credentials or API quotas. Configure a custom domain and add its exact origin to `VIDON_CORS_ORIGINS` before treating the launch as production-ready. Once the final public URL is stable, add it as the canonical URL and publish a matching sitemap; neither can be correct before a public URL exists.

### Watch Online

The Watch Online page accepts YouTube video links, direct video URLs, and supported share links. Public Instagram, Facebook, Snapchat, and YouTube media is staged temporarily on the backend, then offered as a browser download so it goes to the user's configured Downloads location. Staged files are deleted after download or within 24 hours. Playlist files are saved separately, one at a time. TeraBox and DiskWala shares are resolved through their configured API tokens and stream available video files; provider direct-download links are browser-managed. Private, expired, DRM-protected, or provider-blocked media is not supported.
