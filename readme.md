<p align="center">
  <img src="https://h5-static.aoneroom.com/ssrStatic/mbOfficial/public/_nuxt/web-logo.apJjVir2.svg" alt="LOGO" width="200"/>
</p>

# Bandit — MovieBox API (v4.0.0)

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Status](https://img.shields.io/badge/Status-Live-4c1?style=for-the-badge)](https://moviebox.ph)
[![License](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)

## GitHub Pages

- **Repo:** https://github.com/togiiibolt-spec/bandit
- **Pages UI:** https://togiiibolt-spec.github.io/bandit/
- **Local Node:** `npm start` (http://localhost:4173)
- **Cloudflare:** `npx wrangler deploy`

GitHub Pages serves the static `public/` UI only. Point `window.__BANDIT_API_BASE__` in `public/config.js` at a deployed API origin (Cloudflare Worker, Render, or any Node host) and update the `gh-pages` branch's `config.js`. Leave it blank when the API is on the same origin.

---

> **A zero-RAM REST API for MovieBox.** 🚀 Runs on Cloudflare Workers edge network — globally distributed, zero-buffer video streaming, and all metadata endpoints.

---

## ✨ Features

- **🏠 Comprehensive Homepage**: Banners, Trending Now, Hot, Cinema, and custom sections.
- **🔍 Advanced Search**: Real-time keyword suggestions and full-text search.
- **📱 Full Catalog**: Movies, TV Series, Animation, and Rankings with posters, ratings, and metadata.
- **🗃️ Deep Metadata**: IMDb ratings, release dates, high-res posters, genres, cast, seasons, and dub/sub lists.
- **▶️ Zero-Buffer Streaming**: `ReadableStream` pipe-through — video streams without buffering a single byte in memory.
- **🛡️ CDN Bypass**: Cloudflare's native TLS stack is trusted by content delivery networks — no special fingerprinting needed.
- **⚡ Global Edge**: Runs on 300+ Cloudflare edge locations worldwide, ~0ms cold start.

---

## 🛠️ Tech Stack

- **Runtime**: Cloudflare Workers (JavaScript)
- **Networking**: Native `fetch()` API with Cloudflare's TLS stack
- **Deployment**: Wrangler CLI
- **Cost**: Free tier — 100,000 requests/day, ~0 MB RAM per request

---

## 🚀 Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) 18+ and npm
- A [Cloudflare account](https://dash.cloudflare.com/sign-up) (free)

### Local Development

1. **Clone the repository**:
   ```bash
   git clone https://github.com/mdtahseen7/MovieBox-API.git
   cd MovieBox-API
   ```

2. **Install dependencies**:
   ```bash
   npm install
   ```

3. **Start the dev server**:
   ```bash
   npm run dev
   ```
   The API will be available at `http://localhost:8787`

### Deploy to Cloudflare

```bash
npx wrangler login     # one-time auth (opens browser)
npx wrangler deploy    # deploys globally to Cloudflare edge
```

After deployment, your API will be live at:
```
https://moviebox-stream-proxy.<your-subdomain>.workers.dev
```

### Deploy to Vercel

One shared handler (`src/index.js`) plus the TMDB backend (`src/tmdb.js`), served through `server.js`:

| Route | Purpose |
| --- | --- |
| `/tmdb/*`, JSON catalog routes | TMDB catalog + MovieBox playback lookup |
| `/api/stream/:id` | Resolve signed stream URLs (cached at the edge, 60s+ SWR) |
| `/api/subtitle?u=...` | Subtitle fetch + SRT→VTT conversion |
| `/watch/:id` | Node Range-capable media proxy |

Catalog content comes from TMDB; playback is resolved against MovieBox.

**MovieBox access:** the signed mobile protocol (`src/mb.js`, HMAC-MD5 request
signatures, app 4.0.02 headers) is used for search, detail, play-info and
resources. Datacenter egress (Vercel / Cloudflare) is refused by MovieBox with
`440 ServiceNotAvailable`, so `src/mb.js` falls back to tunneling those API
calls through a short-lived public HTTP CONNECT proxy (`src/proxy.js`, Node
runtime only). Direct access is always tried first on residential egress.

**Separate edge media proxy:** the MovieBox video CDN rejects datacenter
requests with 426/429 unless the request is bare (only `Range`). Deploy
`edge/api/watch.js` as its own Vercel project (`bandit-edge`); the web UI sets
`window.__BANDIT_STREAM_BASE__` to it. It resolves the stream list from
`/api/stream` (same URL so the CDN cache is shared), then pipes CDN bytes back
with 206/Range intact.

**Cloudflare Worker:** `npx wrangler deploy` ships the UI plus a Worker that
proxies `/tmdb/`, `/api/` and `/watch/` to the Vercel deployment when
`BANDIT_VERCEL_PROXY = "1"`.

### How the playback bridge resolves a title

`/tmdb/play` searches MovieBox's mobile `subject/search/v2`, ranks hits against
the TMDB title, and picks the best one. Scoring normalizes titles (drops
`[dubs]`, `(Full Movie)`, `S1-S3`, season words), requires the main title word,
penalises missing words, release-year drift and language-dub variants, and
rejects MovieBox's music bucket (`subjectType 6`). When the matched MovieBox
entry is metadata-only (zero media rows), `/api/stream` falls back to an
alternate same-title upload that actually has streams.

Full MovieBox catalog browsing, independent of TMDB:

```bash
curl "$BASE/filter?channelId=1&page=1"          # movies
curl "$BASE/filter?channelId=2&year=2011"       # series from 2011
curl "$BASE/tmdb/catalog?type=anime&page=2"     # normalized JSON
```

Set one of these before deploying:

```bash
npx vercel env add TMDB_API_KEY production       # v3 key
# or
npx vercel env add TMDB_ACCESS_TOKEN production  # v4 read access token
```

```bash
npx vercel login       # one-time auth (device code)
npx vercel --prod      # build + deploy to production
```

Or with a token: `npx vercel --prod --token $VERCEL_TOKEN`.

Serverless limits that matter:

| Setting | Value | Why |
| --- | --- | --- |
| Node `maxDuration` | 60s (Hobby) / 300s (Pro) | JSON routes only, media lives on edge |
| Node `memory` | 1024 MB | streaming only, bytes are never buffered |

### The web app

`public/` holds the streaming site: TMDB rows, browse with genre/sort filters,
search, detail pages with season + episode pickers, and a custom player with
quality switching, MovieBox dub/audio tracks, subtitle languages, resume
points, next-episode, keyboard shortcuts and Picture-in-Picture.

| URL | Page |
| --- | --- |
| `/` | home rows, featured hero, continue watching |
| `#/browse/movie` / `#/browse/tv` / `#/browse/anime` | catalog grid with filters |
| `#/search?q=…` | TMDB search |
| `#/title/movie-123` / `#/title/tv-456` | details, cast, seasons |
| `#/watch/tv-456?se=1&ep=1` | player |


After deployment, your API will be live at:
```
https://<project>.vercel.app
```

---

## 📡 API Endpoints

### 🏠 Home
| Endpoint | Description |
| :--- | :--- |
| `GET /home` | Full homepage data including banners and all sections |
| `GET /home/sections` | List all available section names and counts |
| `GET /home/banner` | Return featured banner items |
| `GET /home/trending` | Get "Trending Now" section |
| `GET /home/hot` | Get "Hot" section |
| `GET /home/cinema` | Get "Cinema" section |
| `GET /home/section/{name}` | Get a specific section by name |

### 🎬 Movies & TV
| Endpoint | Description |
| :--- | :--- |
| `GET /movies?page=1` | Fetch movies (paged, live `/filter` channel 1) |
| `GET /movies/sections` | List movie sections |
| `GET /movies/section/{name}` | Get a movie section by name |
| `GET /tv-series?page=1` | Fetch TV series (channel 2) |
| `GET /tv-series/sections` | List TV series sections |
| `GET /tv-series/section/{name}` | Get a TV series section by name |
| `GET /animation?page=1` | Fetch animations (channel 1006) |
| `GET /animation/sections` | List animation sections |
| `GET /animation/section/{name}` | Get an animation section by name |
| `GET /filter?channelId=1&page=1&year=&genre=&country=&sort=` | Raw paged catalog for any channel |

### 🏆 Ranking
| Endpoint | Description |
| :--- | :--- |
| `GET /ranking` | Get all ranking lists |
| `GET /ranking/sections` | List ranking sections |
| `GET /ranking/section/{name}` | Get a ranking section by name |

### 🔍 Search & Details
| Endpoint | Description |
| :--- | :--- |
| `GET /search?q={query}` | Search for any title |
| `GET /search/suggest?q={query}` | Get autocomplete suggestions |
| `GET /detail/{slug}` | Full metadata, cast, seasons, and stream links |
| `GET /episodes/{slug}` | Get episode list and counts for all seasons |

### ▶️ Streaming (CDN Bypass)
| Endpoint | Description |
| :--- | :--- |
| `GET /api/stream/{subject_id}?detail_path={slug}` | Get raw stream URLs (JSON) |
| `GET /watch/{subject_id}?detail_path={slug}` | **Stream video directly** — zero-buffer proxy |

**`/watch` Parameters:**
| Param | Required | Description |
| :--- | :--- | :--- |
| `detail_path` | ✅ | The movie/show slug |
| `se` | ❌ | Season number (default: `0`) |
| `ep` | ❌ | Episode number (default: `0`) |
| `resolution` | ❌ | `480`, `720`, `1080`, or `0` for highest (default: `0`) |

**Example:**
```
GET /watch/5203417860348986440?detail_path=boyfriend-on-demand-hindi-OXFhFpXHnc6&se=1&ep=1&resolution=480
```

> **How streaming works:** Your player requests → Cloudflare Worker → CDN. The video body is a `ReadableStream` that pipes straight through the Worker without ever being stored in memory. Seeking works via Range header forwarding.

---

## 🤝 Contributing

Contributions, issues, and feature requests are welcome! Feel free to check the [issues page](https://github.com/mdtahseen7/MovieBox-API/issues).

## 📜 License

Distributed under the **MIT License**. See `LICENSE` for more information.

---

<p align="center">
  Made by mdtahseen7 for the Streaming Community
</p>
