# India & Marathi All-in-One Stremio Addon (v5.0.0)

One unified Node.js Stremio addon (`stremio-addon-sdk` ^1.6.10, Node.js >=20) bundling **37 total catalogs**:
- **3 Live TV catalogs:** Marathi Live TV, Sports Live TV (IN) (`India & Hindi` / `All Sports` + search), and Hindi Live TV
- **18 Movie catalogs:**
  - Free & Ad-Supported Indian Movies, Marathi Movies (OTT), Hindi Movies (OTT), All Indian OTT Movies
  - **12 dedicated Indian OTT Movie rows:** JioHotstar (`2336`), Netflix (`8|175`), Prime Video (`119|2100`), ZEE5 (`232`), SonyLIV (`237`), Amazon MX Player (`515` + live lookup), Apple TV+ (`350`), aha (`532`), Sun NXT (`309`), hoichoi (`315`), Lionsgate Play (`561`), and Planet Marathi (live TMDB India lookup; stays empty until TMDB/JustWatch indexes it)
  - Hollywood Movies (IN) & Hollywood (Hindi Titles / IN)
- **16 Series catalogs:**
  - Free & Ad-Supported Indian Series, Marathi Series (OTT), Hindi Web Series (OTT)
  - **12 dedicated Indian OTT Series rows:** matching all 12 platforms above
  - Hollywood Series (IN)
- **Built-in Rate-Limit Protection (new in v5.0.0):**
  - Global TMDB concurrency cap (`8` simultaneous requests) + automatic HTTP `429` retry honoring `Retry-After`
  - In-flight IMDb ID lookup deduplication across rows so simultaneous Home Screen loads don't repeat calls
  - Live daily TMDB India watch-provider ID refresh (merges verified fallback IDs with TMDB's live `/watch/providers` API)
- **7 Custom Channel Slots (`custom_channels.json`)** — Star Sports 1 HD, Star Sports 1 Hindi HD, Star Sports 2 Hindi HD, Star Pravah HD, Colors Marathi HD, Zee Marathi HD, ABP Majha (all start `"enabled": false`)
- **Custom Direct / Torrent Streams (`streams.json`)** — supports raw `magnet:` links (hex or Base32), `infoHash` (+ optional `fileIdx` & `sources`), direct HTTP `.mp4`/`.m3u8` URLs, and bare string shorthand
- **Cinemeta-safe `meta` scoping** — `meta` is restricted strictly to `mtv_`, `stv_`, and `htv_` so Cinemeta handles every `tt...` movie and series

> **Catalogs vs Playback:** This addon supplies *browsing catalogs and metadata* for Indian OTT platforms—it does NOT unlock or bypass DRM for paid platforms. Titles play when you add authorized streams in `streams.json`, pair another stream addon (such as Torrentio, which returns streams when available via P2P), or open them on their official apps.

## Deploy Step-by-Step (Free on Render)
1. Get a free **TMDB API Key (v3)** at `https://www.themoviedb.org/settings/api` (switch Chrome to **Desktop site** on mobile, verify your email first, copy the 32-char API Key—NOT the Read Access Token).
2. Extract this ZIP and upload all 8 files directly into the **root** of your GitHub repository (`.env.example` and `.gitignore` are optional if your phone picker skips dotfiles). Never paste your TMDB key into code.
3. Open `https://dashboard.render.com/` -> **New** -> **Blueprint** -> connect your GitHub repo.
   - Enter your TMDB v3 key for `TMDB_API_KEY`.
   - Leave `CUSTOM_M3U_URL` blank unless you have an authorized M3U playlist URL.
   - Manual fallback: **New** -> **Web Service**, Runtime **Node**, Build Command `npm install`, Start Command `npm start`, Plan **Free**, add `TMDB_API_KEY` in Environment, leave `PORT` unset.
4. Once Render shows **Live**, install `https://<your-service-name>.onrender.com/manifest.json` in Stremio -> **Addons** (same ID `community.india.marathi.allinone`, replaces v4 cleanly).
5. On Fire TV / Android TV (same Stremio account), open **Addons** -> **Sync Addons**.

## Local Testing (Optional, Node.js 20+)
```bash
npm install
npm run check
TMDB_API_KEY=your_tmdb_v3_key_here npm start
```
