/**
 * MovieBox API — Cloudflare Worker
 *
 * A complete port of the Python FastAPI to a zero-RAM Cloudflare Worker.
 * All endpoints use the MovieBox backend JSON APIs directly (no HTML scraping).
 * Video streaming pipes ReadableStream straight through — zero buffering.
 */

import { handleTMDb } from "./tmdb.js";
import { getGuestToken } from "./token.js";
import {
  mbCaptions,
  mbDebug,
  mbDetail,
  mbPlayInfoV2,
  mbResourcesV2,
  mbSearchMobile,
  mbSeasonInfo,
} from "./mb.js";

const BASE_URL = "https://moviebox.ph";
const H5_API = "https://moviebox.ph";
const DEFAULT_DOMAIN = "https://mzfi.me";
const VERCEL_ORIGIN = "https://bandit-ten.vercel.app";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, X-Stream-Resolution",
};

// ══════════════════════════════════════════════════════════════════
// Router
// ══════════════════════════════════════════════════════════════════

const VERCEL_PATHS = ["/tmdb/", "/api/", "/watch/", "/dash/"];

async function proxyToVercel(request, url) {
  const target = new URL(url.pathname + url.search, VERCEL_ORIGIN);
  const headers = new Headers(request.headers);
  headers.delete("host");
  const method = request.method.toUpperCase();
  const init = { method, headers, redirect: "manual" };
  if (method !== "GET" && method !== "HEAD" && request.body) init.body = request.body;
  return fetch(target, init);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, "") || "/";

    // Cloudflare's egress gets 429 from MovieBox; Vercel's does not. Forward
    // every API call to the Vercel deployment and stream the reply back. Only
    // the Cloudflare Worker sets BANDIT_VERCEL_PROXY, so Node/Vercel handle
    // routes locally instead of proxying to themselves.
    if (env?.BANDIT_VERCEL_PROXY === "1" && VERCEL_PATHS.some((prefix) => url.pathname.startsWith(prefix))) {
      return proxyToVercel(request, url);
    }

    try {
      // ── TMDB catalog (discovery, search, details, play bridge) ──
      if (p.startsWith("/tmdb/")) return handleTMDb(p, url.searchParams, env);
      if (p === "/api/diag") return json(await mbDebug(env));

      // ── Home ──────────────────────────────────────────────
      if (p === "/") return handleRoot();
      if (p === "/home") return handleHome();
      if (p === "/home/sections") return handleHomeSections();
      if (p === "/home/banner") return handleHomeBanner();
      if (p === "/home/trending") return handleHomeFilter("trending now", "popular movie");
      if (p === "/home/hot") return handleHomeFilter("hot");
      if (p === "/home/cinema") return handleHomeFilter("cinema", "popular series");

      // ── Home section by name ──────────────────────────────
      let m = p.match(/^\/home\/section\/(.+)$/);
      if (m) return handleHomeSectionByName(decodeURIComponent(m[1]));

      // ── Movies ────────────────────────────────────────────
      if (p === "/movies") return handleCategory("movie", url.searchParams);
      m = p.match(/^\/movies\/sections$/);
      if (m) return handleCategorySections("movie");
      m = p.match(/^\/movies\/section\/(.+)$/);
      if (m) return handleCategorySectionByName("movie", decodeURIComponent(m[1]));

      // ── TV Series ─────────────────────────────────────────
      if (p === "/tv-series") return handleCategory("tv-series", url.searchParams);
      m = p.match(/^\/tv-series\/sections$/);
      if (m) return handleCategorySections("tv-series");
      m = p.match(/^\/tv-series\/section\/(.+)$/);
      if (m) return handleCategorySectionByName("tv-series", decodeURIComponent(m[1]));

      // ── Animation ─────────────────────────────────────────
      if (p === "/animation") return handleCategory("animated-series", url.searchParams);
      m = p.match(/^\/animation\/sections$/);
      if (m) return handleCategorySections("animated-series");
      m = p.match(/^\/animation\/section\/(.+)$/);
      if (m) return handleCategorySectionByName("animated-series", decodeURIComponent(m[1]));

      // ── Ranking ───────────────────────────────────────────
      if (p === "/ranking") return handleRanking();
      m = p.match(/^\/ranking\/sections$/);
      if (m) return handleRankingSections();
      m = p.match(/^\/ranking\/section\/(.+)$/);
      if (m) return handleRankingSectionByName(decodeURIComponent(m[1]));

      // ── Search ────────────────────────────────────────────
      if (p === "/search/suggest") return handleSearchSuggest(url.searchParams);
      if (p === "/search") return handleSearch(url.searchParams);

      // ── Catalog filter (channel pages, paged) ─────────────
      if (p === "/filter") return handleFilter(url.searchParams);

      // ── Detail ────────────────────────────────────────────
      m = p.match(/^\/detail\/(.+)$/);
      if (m) return handleDetail(decodeURIComponent(m[1]));

      // ── Episodes ──────────────────────────────────────────
      m = p.match(/^\/episodes\/(.+)$/);
      if (m) return handleEpisodes(decodeURIComponent(m[1]));

      // ── Streaming ─────────────────────────────────────────
      m = p.match(/^\/api\/stream\/(\d+)$/);
      if (m) return handleStreamApi(m[1], url.searchParams);

      // ── Subtitles (CDN SRT -> WebVTT) ─────────────────────
      if (p === "/api/subtitle") return handleSubtitle(url.searchParams);

      // ── Poster proxy (CDN images) ─────────────────────────
      if (p === "/api/img") return handleImage(url.searchParams);

      m = p.match(/^\/watch\/(\d+)$/);
      if (m) return handleWatch(m[1], url.searchParams, request);

      // DASH / HLS manifest + segment proxy (dash.js / hls.js).
      // Optional {resolution}p segment selects which stream row to serve so
      // relative segment URLs keep working across multiple rendition rows.
      m = p.match(/^\/dash\/(\d+)\/(\d+)\/(\d+)\/(?:(\d+)p\/)?(.+)$/);
      if (m) {
        return handleDash(
          m[1],
          parseInt(m[2], 10) || 0,
          parseInt(m[3], 10) || 0,
          parseInt(m[4], 10) || 0,
          decodeURIComponent(m[5]),
          url.searchParams,
          request
        );
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message || "Internal error" }, 500);
    }
  },
};

// ══════════════════════════════════════════════════════════════════
// GET /  — endpoint listing
// ══════════════════════════════════════════════════════════════════

function handleRoot() {
  return json({
    api: "MovieBox API",
    version: "4.0.0",
    runtime: "Cloudflare Worker (zero RAM)",
    endpoints: {
      home: {
        "/home": "Get home page data (banners and sections)",
        "/home/sections": "List section names",
        "/home/section/{name}": "Get a section by name",
        "/home/banner": "Get banner items",
        "/home/trending": "Get trending section",
        "/home/hot": "Get hot section",
        "/home/cinema": "Get cinema section",
      },
      movies: {
        "/movies": "Get all movies",
        "/movies/sections": "List movie sections",
        "/movies/section/{name}": "Get a movie section by name",
      },
      tv_series: {
        "/tv-series": "Get all TV series",
        "/tv-series/sections": "List TV series sections",
        "/tv-series/section/{name}": "Get a TV series section by name",
      },
      animation: {
        "/animation": "Get all animations",
        "/animation/sections": "List animation sections",
        "/animation/section/{name}": "Get an animation section by name",
      },
      ranking: {
        "/ranking": "Get ranking lists",
        "/ranking/sections": "List ranking sections",
        "/ranking/section/{name}": "Get a ranking section by name",
      },
      search: {
        "/search?q={query}": "Search for titles",
        "/search/suggest?q={query}": "Get autocomplete suggestions",
        "/filter?channelId=1|2|1006&page=1&year=&genre=&country=&sort=":
          "Full MovieBox catalog, paged (1 movies, 2 series, 1006 animation)",
      },
      detail: {
        "/detail/{slug}": "Get full metadata, cast, seasons, streams",
        "/episodes/{slug}": "Get episode list and counts for all seasons",
      },
      streaming: {
        "/api/stream/{subject_id}?detail_path=...": "Get raw stream URLs (JSON)",
        "/watch/{subject_id}?detail_path=...&resolution=480":
          "Stream video directly (zero-buffer proxy). Params: detail_path, se, ep, resolution",
        "/api/subtitle?u={cdn_srt_url}": "CDN subtitle proxy, SRT converted to WebVTT",
        "/api/img?u={cdn_image_url}&w=342": "Image proxy with on-the-fly resize",
      },
      tmdb: {
        "/tmdb/home": "Trending / popular / anime rows from TMDB",
        "/tmdb/browse?type=movie|tv|anime&page=1&genre=&sort=popularity": "Browse catalog",
        "/tmdb/search?q={query}": "Search movies and series",
        "/tmdb/title/{movie|tv}/{id}": "Full details, cast, seasons, trailer",
        "/tmdb/season/{tvId}/{season}": "Episode list for one season",
        "/tmdb/genres?type=movie|tv": "Genre list",
        "/tmdb/play?type=movie|tv&id={tmdbId}&se=&ep=": "Resolve TMDB title to a MovieBox playable subject",
        "/tmdb/catalog?type=movie|tv|anime&page=1&year=&genre=":
          "Browse the raw MovieBox catalog (no TMDB)",
      },
    },
  });
}

// ══════════════════════════════════════════════════════════════════
// GET /home
// ══════════════════════════════════════════════════════════════════

async function fetchHomeData() {
  const resp = await fetch(
    `${H5_API}/wefeed-h5api-bff/home?host=moviebox.ph`,
    { headers: { "User-Agent": UA } }
  );
  if (!resp.ok) throw new Error(`Home API returned ${resp.status}`);
  const body = await resp.json();
  const ops = body?.data?.operatingList || [];

  const sections = [];
  for (const op of ops) {
    const title = op.title || "";

    // Banner
    if (op.banner) {
      const items = (op.banner.items || [])
        .filter((i) => i.title && !i.title.includes("Communities"))
        .map((i) => ({
          name: i.title,
          poster_url:
            i.image?.url || i.subject?.cover?.url || null,
          url: i.detailPath
            ? `${BASE_URL}/detail/${i.detailPath}`
            : null,
          badge: i.subject?.corner || null,
          slug: i.detailPath || null,
        }));
      sections.push({
        section: "Banner",
        count: items.length,
        movies: items,
        more_url: null,
      });
      continue;
    }

    const subs = op.subjects || [];
    if (!subs.length || !title) continue;

    const movies = subs.map((s) => ({
      name: s.title || s.name,
      poster_url: s.cover?.url || s.thumbnail || null,
      url: s.detailPath ? `${BASE_URL}/detail/${s.detailPath}` : null,
      slug: s.detailPath || null,
      badge: s.corner || null,
      blurhash: s.cover?.blurHash || null,
    }));

    sections.push({
      section: title,
      count: movies.length,
      movies,
      more_url: null,
    });
  }
  return sections;
}

async function handleHome() {
  const sections = await fetchHomeData();
  return json({
    source: `${H5_API}/wefeed-h5api-bff/home`,
    total_sections: sections.length,
    poster_map_size: 0,
    sections,
  });
}

async function handleHomeSections() {
  const sections = await fetchHomeData();
  return json({
    total: sections.length,
    sections: sections.map((s) => ({
      name: s.section,
      count: s.count,
      more_url: s.more_url,
    })),
  });
}

async function handleHomeBanner() {
  const sections = await fetchHomeData();
  const banner = sections.find((s) => s.section === "Banner");
  return json({
    count: banner ? banner.count : 0,
    featured: banner ? banner.movies : [],
  });
}

async function handleHomeFilter(...keywords) {
  const sections = await fetchHomeData();
  const match = sections.find((s) =>
    keywords.some((kw) => s.section.toLowerCase().includes(kw))
  );
  if (!match) return json({ error: "Section not found" }, 404);
  return json(match);
}

async function handleHomeSectionByName(name) {
  const sections = await fetchHomeData();
  const matched = sections.filter((s) =>
    s.section.toLowerCase().includes(name.toLowerCase())
  );
  if (!matched.length) {
    return json(
      {
        message: `No section matching '${name}'`,
        available: sections.map((s) => s.section),
      },
      404
    );
  }
  return json({ results: matched });
}

// ══════════════════════════════════════════════════════════════════
// GET /movies, /tv-series, /animation  (category pages)
// Uses the backend filter API instead of scraping HTML
// ══════════════════════════════════════════════════════════════════

/* channelId: 1 = movies, 2 = series, 1006 = animation. */
const MB_CHANNELS = { movie: 1, "tv-series": 2, "animated-series": 1006 };

async function mbListHeaders(force = false) {
  const token = await getGuestToken(undefined, force);
  return {
    "User-Agent": UA,
    accept: "application/json",
    Referer: `${BASE_URL}/`,
    "X-Request-Lang": "en",
    "X-Client-Info": '{"timezone":"UTC"}',
    "x-no-high-risk-restrict": "0",
    Authorization: `Bearer ${token}`,
  };
}

function mbItem(s) {
  return {
    name: s.title || s.name || "",
    poster_url: s.cover?.url || null,
    url: s.detailPath ? `${BASE_URL}/detail/${s.detailPath}` : null,
    slug: s.detailPath || null,
    subject_id: s.subjectId ? String(s.subjectId) : null,
    badge: s.corner || null,
    blurhash: s.cover?.blurHash || null,
    year: String(s.releaseDate || "").slice(0, 4) || null,
    rating: s.imdbRatingValue || null,
    genre: s.genre || null,
  };
}

async function fetchCategoryData(category, page = 1) {
  const channelId = MB_CHANNELS[category] || 1;

  // /subject/filter is dead; /filter is the endpoint the MovieBox web app uses.
  const resp = await fetch(
    `${H5_API}/wefeed-h5api-bff/filter?channelId=${channelId}&page=${page}`,
    { headers: await mbListHeaders() }
  );
  if (!resp.ok) throw new Error(`Category API returned ${resp.status}`);

  const body = await resp.json();
  const list = body?.data?.subjectList || {};
  const items = list.items || [];
  const movies = items.map(mbItem).filter((m) => m.slug);

  return [
    {
      section: categoryLabel(category),
      more_url: `${BASE_URL}/filter?channelId=${channelId}&page=${Number(page) + 1}`,
      page: Number(page),
      has_more: !!list.pager?.hasMore,
      count: movies.length,
      movies,
    },
  ];
}

function categoryLabel(category) {
  if (category === "movie") return "All Movies";
  if (category === "tv-series") return "All TV Series";
  return "All Animation";
}

async function handleCategory(category, params) {
  const page = Math.max(1, parseInt(params?.get("page") || "1", 10));
  const sections = await fetchCategoryData(category, page);
  return json({
    source: `${H5_API}/wefeed-h5api-bff/filter`,
    category,
    page,
    total_sections: sections.length,
    sections,
  });
}

async function handleCategorySections(category) {
  const sections = await fetchCategoryData(category);
  return json({
    total: sections.length,
    sections: sections.map((s) => ({
      name: s.section,
      count: s.count,
      more_url: s.more_url,
    })),
  });
}

async function handleCategorySectionByName(category, name) {
  const sections = await fetchCategoryData(category);
  const matched = sections.filter((s) =>
    s.section.toLowerCase().includes(name.toLowerCase())
  );
  if (!matched.length) {
    return json(
      {
        message: `No section matching '${name}'`,
        available: sections.map((s) => s.section),
      },
      404
    );
  }
  return json({ results: matched });
}

// ══════════════════════════════════════════════════════════════════
// GET /ranking
// ══════════════════════════════════════════════════════════════════

async function fetchRankingData() {
  try {
    const menuResp = await fetch(`${H5_API}/wefeed-h5api-bff/ranking-list`, {
      headers: mbListHeaders(),
    });
    if (menuResp.ok) {
      const menuBody = await menuResp.json();
      const menus = (menuBody?.data?.rankingList || []).filter((m) => m?.id);
      const picked = menus.slice(0, 4);

      const lists = await Promise.all(
        picked.map(async (menu) => {
          try {
            const r = await fetch(
              `${H5_API}/wefeed-h5api-bff/ranking-list/content?id=${encodeURIComponent(menu.id)}&page=1&perPage=20`,
              { headers: await mbListHeaders() }
            );
            if (!r.ok) return null;
            const j = await r.json();
            const items = j?.data?.subjectList || [];
            const movies = items
              .map((s, i) => ({ ...mbItem(s), rank: String(i + 1) }))
              .filter((m) => m.slug);
            if (!movies.length) return null;
            return {
              section: menu.name || "Most Watched",
              more_url: `${BASE_URL}/ranking-list/content?id=${encodeURIComponent(menu.id)}&page=2`,
              count: movies.length,
              movies,
            };
          } catch {
            return null;
          }
        })
      );

      const sections = lists.filter(Boolean);
      if (sections.some((s) => s.movies.length)) return sections;
    }
  } catch {
    /* fall through to the home feed */
  }

  // Last resort: rank the popular home rows.
  const sections = await fetchHomeData();
  const picks = sections
    .filter((s) => /popular|trending|top|anime|hot/i.test(s.section) && s.movies.length)
    .slice(0, 6);
  return picks.map((s) => ({
    section: `${s.section} · Top 10`,
    more_url: null,
    count: Math.min(10, s.movies.length),
    movies: s.movies.slice(0, 10).map((m, i) => ({ ...m, rank: String(i + 1) })),
  }));
}

async function handleRanking() {
  const sections = await fetchRankingData();
  return json({
    source: `${H5_API}/wefeed-h5api-bff/ranking-list`,
    total_sections: sections.length,
    poster_map_size: 0,
    sections,
  });
}

async function handleRankingSections() {
  const sections = await fetchRankingData();
  return json({
    total: sections.length,
    sections: sections.map((s) => ({
      name: s.section,
      count: s.count,
      more_url: s.more_url,
    })),
  });
}

async function handleRankingSectionByName(name) {
  const sections = await fetchRankingData();
  const matched = sections.filter((s) =>
    s.section.toLowerCase().includes(name.toLowerCase())
  );
  if (!matched.length) {
    return json(
      {
        message: `No section matching '${name}'`,
        available: sections.map((s) => s.section),
      },
      404
    );
  }
  return json({ results: matched });
}

// ══════════════════════════════════════════════════════════════════
// GET /search/suggest  and  GET /search
// ══════════════════════════════════════════════════════════════════

async function handleFilter(params) {
  const channelId = Number(params.get("channelId")) || 1;
  const page = Math.max(1, parseInt(params.get("page") || "1", 10));

  const qs = new URLSearchParams({ channelId: String(channelId), page: String(page) });
  for (const key of ["genre", "country", "year", "sort", "rate", "classify", "grade", "tag"]) {
    const v = params.get(key);
    if (v) qs.append(key, v);
  }

  const resp = await fetch(`${H5_API}/wefeed-h5api-bff/filter?${qs.toString()}`, {
    headers: await mbListHeaders(),
  });
  if (!resp.ok) return json({ error: `Filter API returned ${resp.status}` }, 502);

  const body = await resp.json();
  const list = body?.data?.subjectList || {};
  const movies = (list.items || []).map(mbItem).filter((m) => m.slug);

  return json({
    source: `${H5_API}/wefeed-h5api-bff/filter`,
    channelId,
    page,
    has_more: !!list.pager?.hasMore,
    count: movies.length,
    movies,
  });
}

async function handleSearchSuggest(params) {
  const q = params.get("q");
  if (!q) return json({ error: "q parameter required" }, 400);
  const raw = await mbSearchMobile(q, 1, 12, 0).catch(() => []);
  const suggestions = [...new Set(raw.map((i) => i.title).filter(Boolean))].slice(0, 10);
  return json({ query: q, suggestions });
}

async function handleSearch(params) {
  const q = (params.get("q") || "").trim();
  if (!q) return json({ error: "q parameter required" }, 400);

  const page = Math.max(1, parseInt(params.get("page") || "1", 10));
  const perPage = Math.min(20, Math.max(1, parseInt(params.get("perPage") || "20", 10)));

  const raw = await mbSearchMobile(q, page, perPage, 0).catch(() => []);
  const seenIds = new Set();
  const movies = [];
  for (const s of raw) {
    if (!s || !s.subjectId || !s.title) continue;
    const sid = String(s.subjectId);
    if (seenIds.has(sid)) continue;
    seenIds.add(sid);
    movies.push({
      name: s.title || "",
      poster_url: s.cover?.url || null,
      url: `${BASE_URL}/detail/${sid}`,
      slug: sid,
      subject_id: sid,
      badge: s.corner || null,
      blurhash: s.cover?.blurHash || null,
      year: String(s.releaseDate || "").slice(0, 4) || null,
      rating: s.imdbRatingValue || null,
    });
  }

  return json({ query: q, page, count: movies.length, movies });
}

// ══════════════════════════════════════════════════════════════════
// GET /detail/{slug}  — full metadata from NUXT_DATA
// ══════════════════════════════════════════════════════════════════

async function handleDetail(slug) {
  const pageUrl = `${BASE_URL}/detail/${slug}`;
  const resp = await fetch(pageUrl, {
    headers: { "User-Agent": UA },
    redirect: "follow",
  });
  if (!resp.ok) return json({ error: "Movie not found" }, 404);
  const html = await resp.text();

  // Extract __NUXT_DATA__
  const match = html.match(
    /<script[^>]+id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/
  );
  if (!match) return json({ error: "Could not find NUXT data" }, 500);

  let nuxt;
  try {
    nuxt = JSON.parse(match[1]);
  } catch {
    return json({ error: "Failed to parse NUXT data" }, 500);
  }
  if (!Array.isArray(nuxt)) return json({ error: "Unexpected NUXT format" }, 500);

  // Resolve NUXT references
  function resolve(index) {
    if (typeof index !== "number" || index < 0 || index >= nuxt.length) return index;
    const val = nuxt[index];
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const out = {};
      for (const [k, v] of Object.entries(val)) out[k] = resolve(v);
      return out;
    }
    if (Array.isArray(val)) return val.map(resolve);
    return val;
  }

  // Find movie metadata, seasons, cast, reviews
  let movieDict = null;
  let seasons = [];
  let topCast = [];
  let userReviews = [];

  for (let i = 0; i < nuxt.length; i++) {
    const resolved = resolve(i);
    if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) continue;

    if (resolved.subjectId && resolved.title && resolved.duration && !movieDict) {
      movieDict = resolved;
    }
    if (resolved.seasons) seasons = resolved.seasons;
    if (resolved.stars) topCast = resolved.stars;
    if (
      resolved.items &&
      Array.isArray(resolved.items) &&
      resolved.items.some((it) => it && typeof it === "object" && it.content)
    ) {
      userReviews = resolved.items;
    }
  }

  if (!movieDict) return json({ error: "Could not extract movie metadata" }, 404);

  // Collect stream URLs from raw data
  const mp4Urls = nuxt.filter((v) => typeof v === "string" && v.includes(".mp4"));
  const hlsUrls = nuxt.filter(
    (v) => typeof v === "string" && (v.includes(".m3u8") || v.includes("/m3u8/"))
  );

  return json({
    slug,
    source: pageUrl,
    metadata: {
      id: movieDict.subjectId,
      title: movieDict.title,
      description: movieDict.description,
      release_date: movieDict.releaseDate,
      duration: movieDict.duration,
      genre: movieDict.genre,
      country: movieDict.countryName,
      imdb_rating: movieDict.imdbRatingValue,
      poster:
        movieDict.cover && typeof movieDict.cover === "object"
          ? movieDict.cover.url
          : null,
      badge: movieDict.corner,
      dubs: movieDict.dubs || [],
      top_cast: topCast,
      seasons,
      user_reviews: userReviews
        .filter((r) => r && typeof r === "object" && r.content)
        .map((r) => ({
          user: r.user?.nickname || null,
          content: r.content,
          created_at: r.createdAt || null,
        })),
    },
    streams: { mp4: mp4Urls, hls: hlsUrls },
  });
}

// ══════════════════════════════════════════════════════════════════
// GET /episodes/{slug}  — episode list from detail API
// ══════════════════════════════════════════════════════════════════

async function handleEpisodes(slug) {
  if (!/^\d+$/.test(slug)) {
    return json({ error: "Movie/Series not found; use a numeric subject id" }, 404);
  }
  const data = await mbDetail(slug).catch(() => null);
  if (!data) return json({ error: "Movie/Series not found" }, 404);
  const subjectId = String(data.subjectId || slug);
  const info = await mbSeasonInfo(subjectId).catch(() => null);
  const seasonsData = info?.seasons || [];

  if (!seasonsData.length) {
    return json({
      slug,
      subject_id: subjectId,
      title: data.title || null,
      message: "No seasons/episodes found. This might be a movie.",
      seasons: []
    });
  }

  const seasons = seasonsData.map((s) => {
    const epCount = s.maxEp || 0;
    const episodes = [];
    for (let i = 1; i <= epCount; i++) {
      episodes.push({
        name: `Episode ${i}`,
        ep: i,
        se: s.se,
        watch_url: `/watch/${subjectId}?detail_path=${subjectId}&se=${s.se}&ep=${i}`,
        stream_api_url: `/api/stream/${subjectId}?detail_path=${subjectId}&se=${s.se}&ep=${i}`
      });
    }
    return {
      season: s.se,
      episode_count: epCount,
      episodes
    };
  });

  return json({
    slug,
    subject_id: subjectId,
    title: data.title || null,
    total_seasons: seasons.length,
    seasons
  });
}

// ══════════════════════════════════════════════════════════════════
// GET /api/stream/{subject_id}  — raw stream URLs
// ══════════════════════════════════════════════════════════════════

async function discoverDomain() {
  try {
    const resp = await fetch(
      `${H5_API}/wefeed-h5api-bff/media-player/get-domain`,
      { headers: { "User-Agent": UA, "X-Client-Type": "h5" } }
    );
    if (resp.ok) {
      const d = await resp.json();
      return (d.data || DEFAULT_DOMAIN).replace(/\/+$/, "");
    }
  } catch {}
  return DEFAULT_DOMAIN;
}

const streamCache = new Map();
// Keep resolved source metadata long enough that per-segment /dash redirects
// don't re-run the slow MovieBox lookup on every chunk. New plays use
// fetchStreams(..., { force: true }) so they still get a fresh signature.
const STREAM_CACHE_TTL = 5 * 60 * 1000;
const streamPending = new Map();

async function fetchStreams(subjectId, se, ep, opts = {}) {
  const season = parseInt(se, 10) || 0;
  const episode = parseInt(ep, 10) || 0;
  const cacheKey = `${subjectId}|${season}|${episode}`;
  const cached = streamCache.get(cacheKey);
  if (!opts.force && cached && Date.now() - cached.at < STREAM_CACHE_TTL) return cached.value;
  if (streamPending.has(cacheKey)) return streamPending.get(cacheKey);

  const job = (async () => {
    const value = await fetchStreamsUncached(subjectId, season, episode);
    if (value && value.sources && value.sources.length) {
      streamCache.set(cacheKey, { at: Date.now(), value });
      if (streamCache.size > 100) {
        const oldest = [...streamCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) streamCache.delete(oldest[0]);
      }
    }
    return value;
  })();
  streamPending.set(cacheKey, job);
  try {
    return await job;
  } finally {
    streamPending.delete(cacheKey);
  }
}

async function fetchResourceTiers(subjectId, season, episode) {
  const [r1080, r480, r360] = await Promise.all([
    mbResourcesV2(subjectId, season, episode, 1080).catch(() => ({})),
    mbResourcesV2(subjectId, season, episode, 480).catch(() => ({})),
    mbResourcesV2(subjectId, season, episode, 360).catch(() => ({})),
  ]);
  // The resource endpoint answers one tier at a time: 1080 returns the 1080
  // row (often an empty link), 480 returns the 480 row. Merge them so every
  // tier the catalogue exposes is offered to the player.
  const merged = { ...(r1080 || {}) };
  const list = [...(r1080?.list || []), ...(r480?.list || []), ...(r360?.list || [])];
  const byKey = new Map();
  for (const row of list) {
    if (!row) continue;
    const key = `${row.ep || 0}|${row.resolution || 0}|${row.codecName || ""}|${row.resourceId || ""}`;
    const prev = byKey.get(key);
    if (!prev || (!prev.resourceLink && row.resourceLink)) byKey.set(key, row);
  }
  merged.list = [...byKey.values()];
  return merged;
}

// MovieBox exposes each language version (original, dubs) as its own subject
// id. Normalize that catalogue list into selectable audio tracks; skip
// subtitle-only variants ("Arabic sub", ...).
function normalizeAudioTracks(dubs, currentSubjectId) {
  const out = [];
  const seen = new Set();
  for (const d of Array.isArray(dubs) ? dubs : []) {
    if (!d || !d.subjectId) continue;
    const name = String(d.lanName || d.lanCode || "Audio").trim();
    if (!d.original && /\bsub(?:s|titles?|bed)?\b/i.test(name) && !/\bdub\b/i.test(name)) continue;
    const id = String(d.subjectId);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      subject_id: id,
      language: name,
      code: d.lanCode || null,
      original: !!d.original,
    });
  }
  const current = String(currentSubjectId || "");
  if (current && !out.some((t) => t.subject_id === current)) {
    out.unshift({ subject_id: current, language: "Original Audio", code: null, original: true });
  }
  return out;
}

function parseDurationSeconds(raw) {
  if (typeof raw === "number" && isFinite(raw)) return raw;
  const text = String(raw || "").trim();
  if (!text) return 0;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const m = /(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(text);
  if (!m) return 0;
  return (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
}

async function fetchStreamsUncached(subjectId, season, episode) {
  const startedAt = Date.now();
  let [playInfo, res480, detail] = await Promise.all([
    mbPlayInfoV2(subjectId, season, episode).catch(() => ({})),
    fetchResourceTiers(subjectId, season, episode),
    mbDetail(subjectId).catch(() => null),
  ]);
  // Proxy pools churn; if both lookups came back empty, give the pool one
  // fresh shot before declaring the title unplayable.
  if (!(res480?.list || []).some((r) => r?.resourceLink) && !(playInfo?.streams || []).length) {
    [playInfo, res480] = await Promise.all([
      mbPlayInfoV2(subjectId, season, episode).catch(() => ({})),
      fetchResourceTiers(subjectId, season, episode),
    ]);
  }

  const expectedDuration = Math.round(
    Number(detail?.durationSeconds) || parseDurationSeconds(detail?.duration) || 0
  );
  const isMovie = Number(detail?.subjectType) === 1 || (season === 0 && episode === 0);
  const looksPreview = (url, seconds) => {
    if (/\/preview\//i.test(String(url || ""))) return true;
    const dur = Number(seconds) || 0;
    return !!(isMovie && expectedDuration > 1200 && dur > 0 && dur < expectedDuration * 0.5);
  };

  const collectMp4 = (data) => {
    const out = [];
    for (const r of data?.list || []) {
      const url = String(r?.resourceLink || "").trim();
      if (!url) continue;
      const rEp = Number(r.ep) || 0;
      if (episode > 0 && rEp > 0 && rEp !== episode) continue;
      const resNum = parseInt(r.resolution, 10) || 0;
      out.push({
        resolution: resNum ? `${resNum}p` : "Unknown",
        format: r.codecName ? `MP4 (${String(r.codecName).toUpperCase()})` : "MP4",
        codec: r.codecName || null,
        url,
        size_bytes: r.size || null,
        id: r.resourceId || null,
        kind: "mp4",
        preview: looksPreview(url, r.duration),
        duration: Number(r.duration) || null,
      });
    }
    return out;
  };

  let raw = collectMp4(res480);
  let playStreams = playInfo?.streams || [];

  // Some MovieBox catalogue entries (e.g. one language version) are metadata
  // only and hold zero media rows. Fall back to an alternate version of the
  // same title that actually has streams (dub/duplicate upload).
  if (!raw.length && !playStreams.length) {
    let rawTitle = String(res480?.subjectTitle || playInfo?.title || "").trim();
    if (!rawTitle) {
      const det = await mbDetail(subjectId).catch(() => null);
      rawTitle = String(det?.title || "").trim();
    }
    if (rawTitle) {
      const normTitle = (t) =>
        String(t || "")
          .toLowerCase()
          .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
          .replace(/[^a-z0-9]+/g, " ")
          .trim();
      const baseTitle = normTitle(rawTitle);
      const wantType = Number(res480?.subjectType || 0);
      const items = await mbSearchMobile(rawTitle, 1, 20, 0).catch(() => []);
      const alts = (items || [])
        .filter((it) => {
          const id = String(it?.subjectId || "");
          if (!id || id === String(subjectId)) return false;
          if (wantType && it.subjectType && Number(it.subjectType) !== wantType) return false;
          return normTitle(it.title) === baseTitle;
        })
        .slice(0, 4);
      for (const alt of alts) {
        const altId = String(alt.subjectId);
        const [altPi, altRes] = await Promise.all([
          mbPlayInfoV2(altId, season, episode).catch(() => ({})),
          fetchResourceTiers(altId, season, episode),
        ]);
        const altRaw = collectMp4(altRes);
        const altStreams = altPi?.streams || [];
        if (altRaw.length || altStreams.length) {
          raw = altRaw;
          playStreams = altStreams;
          const altDetail = await mbDetail(altId).catch(() => null);
          if (altDetail && (altDetail.dubs || []).length) detail = altDetail;
          break;
        }
      }
    }
  }

  if (!raw.length && Date.now() - startedAt < 20000) {
    const res360 = await mbResourcesV2(subjectId, season, episode, 360).catch(() => ({}));
    raw = collectMp4(res360);
  }

  // The audio-version list comes from a separate detail call. When all API
  // calls share a single proxy, the parallel detail request can lose the race
  // and come back empty; retry it now that the media lookups have settled.
  if (!detail || !Array.isArray(detail.dubs) || !detail.dubs.length) {
    const retryDetail = await mbDetail(subjectId).catch(() => null);
    if (retryDetail) detail = retryDetail;
  }

  const seen = new Set();
  const sources = [];
  const addSource = (s) => {
    if (!s || !s.url || seen.has(s.url)) return;
    seen.add(s.url);
    sources.push(s);
  };
  for (const s of raw) addSource(s);

  // Offer every play-info row alongside the direct MP4 rows:
  //   HLS  -> H.264 ladders (incl. 1080p) played through hls.js via /dash/
  //   DASH -> HEVC manifests played through dash.js + the HEVC transcoder
  //   MP4  -> progressive fallback
  for (const st of playStreams) {
    if (!st || !st.url) continue;
    const fmt = String(st.format || "DASH").toUpperCase();
    const resList = String(st.resolutions || "")
      .split(",")
      .map((n) => parseInt(n, 10))
      .filter(Boolean);
    const stPreview = looksPreview(st.url, st.duration);
    if (fmt === "DASH") {
      const resNum = resList.length ? Math.max(...resList) : 0;
      addSource({
        resolution: resNum ? `${resNum}p` : "Auto",
        format: "DASH",
        codec: st.codecName || null,
        url: st.url,
        sign_cookie: st.signCookie || "",
        size_bytes: st.size || null,
        id: st.id || null,
        kind: "dash",
        preview: stPreview,
        duration: Number(st.duration) || null,
      });
    } else if (fmt === "HLS") {
      if (!resList.length) {
        addSource({
          resolution: "Auto",
          format: "HLS",
          codec: st.codecName || null,
          url: st.url,
          sign_cookie: st.signCookie || "",
          size_bytes: st.size || null,
          id: st.id || null,
          kind: "hls",
          preview: stPreview,
          duration: Number(st.duration) || null,
        });
      } else {
        for (const resNum of resList) {
          addSource({
            resolution: `${resNum}p`,
            format: "HLS",
            codec: st.codecName || null,
            url: st.url,
            sign_cookie: st.signCookie || "",
            size_bytes: st.size || null,
            id: st.id || null,
            kind: "hls",
            preview: stPreview,
            duration: Number(st.duration) || null,
          });
        }
      }
    } else {
      const resNum = resList.length ? Math.max(...resList) : 0;
      addSource({
        resolution: resNum ? `${resNum}p` : "Auto",
        format: fmt,
        codec: st.codecName || null,
        url: st.url,
        sign_cookie: st.signCookie || "",
        size_bytes: st.size || null,
        id: st.id || null,
        kind: fmt.toLowerCase(),
        preview: stPreview,
        duration: Number(st.duration) || null,
      });
    }
  }

  const codecRank = (c) => (/h264|avc/i.test(String(c || "")) ? 0 : /hevc|hvc|h265/i.test(String(c || "")) ? 1 : 0);
  sources.sort(
    (a, b) =>
      (parseInt(b.resolution, 10) || 0) - (parseInt(a.resolution, 10) || 0) ||
      codecRank(a.codec) - codecRank(b.codec)
  );
  return {
    sources,
    streamId: playStreams[0]?.id || null,
    playInfo,
    audioTracks: normalizeAudioTracks(detail?.dubs, subjectId),
    preview: sources.length > 0 && sources.every((s) => s.preview === true),
    durationSeconds: expectedDuration || null,
  };
}

async function handleStreamApi(subjectId, params) {
  const se = params.get("se") || "0";
  const ep = params.get("ep") || "0";

  let result;
  try {
    result = await fetchStreams(subjectId, se, ep, { force: true });
  } catch (err) {
    return json({ error: `Stream lookup failed: ${err.message || err}` }, 502);
  }
  const { sources, streamId, playInfo, audioTracks, preview, durationSeconds } = result;

  if (!sources.length) return json({ error: "No streams found" }, 404);

  // Audio versions belong to the original subject's detail record. When the
  // requested subject is a dub, merge its own dubs with the original's so the
  // selector never collapses to a single "Original Audio" row.
  let mergedTracks = audioTracks || [];
  const detailPath = params.get("detail_path") || "";
  if (/^\d+$/.test(detailPath) && detailPath !== String(subjectId)) {
    const originalDetail = await mbDetail(detailPath).catch(() => null);
    if (originalDetail && Array.isArray(originalDetail.dubs) && originalDetail.dubs.length) {
      mergedTracks = normalizeAudioTracks(
        originalDetail.dubs,
        originalDetail.subjectId || detailPath
      );
    }
  }
  if (mergedTracks.length <= 1 && String(detailPath || "") !== String(subjectId)) {
    const ownDetail = await mbDetail(subjectId).catch(() => null);
    if (ownDetail && Array.isArray(ownDetail.dubs) && ownDetail.dubs.length) {
      mergedTracks = normalizeAudioTracks(ownDetail.dubs, ownDetail.subjectId || subjectId);
    }
  }
  if (!mergedTracks.length) mergedTracks = normalizeAudioTracks([], detailPath || subjectId);
  // Make sure the selected version itself is always selectable.
  const currentId = String(subjectId);
  if (currentId && !mergedTracks.some((t) => String(t.subject_id) === currentId)) {
    mergedTracks = [
      { subject_id: currentId, language: "Current audio", code: null, original: false },
      ...mergedTracks,
    ];
  }

  // Every tier the catalogue advertises (including 1080p) for the quality menu,
  // plus the tiers that actually have a playable link.
  const advertised = new Set();
  for (const s of sources) {
    const n = parseInt(s.resolution, 10);
    if (n > 0) advertised.add(n);
  }
  for (const st of playInfo?.streams || []) {
    for (const part of String(st?.resolutions || "").split(",")) {
      const n = parseInt(part, 10);
      if (n > 0) advertised.add(n);
    }
  }

  const subtitles = [];
  try {
    const caps = await Promise.race([
      mbCaptions(subjectId, streamId),
      new Promise((resolve) => setTimeout(() => resolve([]), 5000)),
    ]);
    for (const s of caps) {
      if (!s || !s.url) continue;
      subtitles.push({
        language: s.lanName || s.lan || "Unknown",
        code: s.lan || null,
        url: s.url,
        size: s.size ? parseInt(s.size, 10) : null,
        delay: s.delay || 0,
      });
    }
  } catch (err) {
    console.error("Subtitle fetch failed:", err);
  }

  return json(
    {
      subject_id: subjectId,
      detail_path: params.get("detail_path") || subjectId,
      season: parseInt(se, 10) || 0,
      episode: parseInt(ep, 10) || 0,
      stream_domain: "https://mzfi.me",
      count: sources.length,
      available_resolutions: [...advertised].sort((a, b) => b - a),
      sources,
      audio_tracks: mergedTracks,
      preview: !!preview,
      duration_seconds: durationSeconds || null,
      subtitles,
    },
    200,
    { noStore: true }
  );
}

// ══════════════════════════════════════════════════════════════════
// GET /watch/{subject_id}  — zero-buffer video streaming
// ══════════════════════════════════════════════════════════════════

async function handleWatch(subjectId, params, request) {
  const se = params.get("se") || "0";
  const ep = params.get("ep") || "0";
  const resolution = parseInt(params.get("resolution") || "0", 10);

  let streams = [];
  try {
    const result = await fetchStreams(subjectId, se, ep);
    streams = result.sources || [];
  } catch (err) {
    return json({ error: `Stream lookup failed: ${err.message || err}` }, 502);
  }
  if (!streams.length) return json({ error: "No streams found" }, 404);
  // Direct proxy only handles progressive MP4 rows, not adaptive manifests.
  const playable = streams.filter((s) => s.kind !== "dash" && s.kind !== "hls");
  if (!playable.length) {
    return json({ error: "Only adaptive streams available for this title" }, 422);
  }

  // Pick resolution: exact match first, then the closest lower tier, then best.
  const ranked = [...playable].sort(
    (a, b) => (parseInt(b.resolution, 10) || 0) - (parseInt(a.resolution, 10) || 0)
  );
  let stream;
  if (resolution > 0) {
    stream =
      ranked.find((s) => parseInt(s.resolution, 10) === resolution) ||
      ranked.find((s) => (parseInt(s.resolution, 10) || 0) <= resolution) ||
      ranked[0];
  } else {
    stream = ranked[0];
  }

  const streamUrl = stream.url;
  if (!streamUrl) return json({ error: "Stream URL is empty" }, 404);

  // The bcdn Tengine edge answers 428/429 when sent browser-style Referer/
  // Origin/UA headers; a bare request (only Range) gets 200/206.
  const cdnHeaders = {};
  if (stream.sign_cookie) cdnHeaders.Cookie = stream.sign_cookie;

  // Forward Range header for seeking
  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) cdnHeaders.Range = rangeHeader;

  const vidResp = await fetch(streamUrl, {
    headers: cdnHeaders,
    redirect: "follow",
  });

  if (vidResp.status !== 200 && vidResp.status !== 206) {
    const errBody = await vidResp.text();
    return json(
      { error: `CDN returned ${vidResp.status}`, detail: errBody.slice(0, 200) },
      vidResp.status
    );
  }

  // Response headers
  const respHeaders = new Headers(CORS);
  respHeaders.set("Accept-Ranges", "bytes");
  respHeaders.set(
    "Content-Type",
    vidResp.headers.get("Content-Type") || "video/mp4"
  );
  respHeaders.set("X-Stream-Resolution", `${parseInt(stream.resolution, 10) || 0}p`);
  respHeaders.set("Cache-Control", "no-store");

  const cl = vidResp.headers.get("Content-Length");
  if (cl) respHeaders.set("Content-Length", cl);
  const cr = vidResp.headers.get("Content-Range");
  if (cr) respHeaders.set("Content-Range", cr);

  // Pipe ReadableStream straight through — ZERO buffering
  return new Response(vidResp.body, {
    status: vidResp.status,
    headers: respHeaders,
  });
}

// ══════════════════════════════════════════════════════════════════
// GET /dash/{subject_id}/{se}/{ep}/{file}  — DASH manifest/segment proxy
//
// MovieBox ships newer titles as DASH-only HEVC streams (MPD + fMP4
// segments). dash.js fetches the manifest through this route, and every
// relative segment URL resolves back through it with the signed cookie and
// Range header forwarded to the CDN.
// ══════════════════════════════════════════════════════════════════

const DASH_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/;
const safeDashPath = (f) =>
  typeof f === "string" && f.length > 0 && f.length <= 300 && f.split("/").every((seg) => DASH_SEG_RE.test(seg));

const HLS_LADDER = {
  2160: [3840, 2160, 14000000],
  1440: [2560, 1440, 8000000],
  1080: [1920, 1080, 5000000],
  720: [1280, 720, 2600000],
  480: [854, 480, 1200000],
  360: [640, 360, 700000],
  240: [426, 240, 400000],
};

const MEDIA_TYPES = {
  m3u8: "application/vnd.apple.mpegurl",
  mpd: "application/dash+xml",
  ts: "video/mp2t",
  m4s: "video/mp4",
  mp4: "video/mp4",
  m4a: "audio/mp4",
  aac: "audio/aac",
  vtt: "text/vtt",
};

const mediaType = (file) => {
  const ext = String(file).toLowerCase().split(".").pop();
  return MEDIA_TYPES[ext] || "application/octet-stream";
};

async function cdnFetch(target, cdnHeaders) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(target, { headers: cdnHeaders, redirect: "follow" });
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        try { await res.arrayBuffer(); } catch {}
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
    }
  }
  throw lastErr || new Error("CDN fetch failed");
}

// Rewrite a media playlist so every segment resolves back through this proxy
// (keeps the signed CDN cookie server-side and works for nested playlists).
const EDGE_MEDIA_BASE =
  (typeof process !== "undefined" && process.env && process.env.BANDIT_EDGE_MEDIA) ||
  "https://bandit-edge.vercel.app/api/dash";

const edgeMediaUrl = (target, cookie) =>
  `${EDGE_MEDIA_BASE}?u=${encodeURIComponent(target)}&c=${encodeURIComponent(cookie || "")}`;

const EDGE_MEDIA_HOSTS = ["hakunaymatata.com", "aoneroom.com"];
const edgeAllowed = (host) =>
  EDGE_MEDIA_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));

// Rewrite HLS media playlists so segments/keys go straight to the fast edge
// media proxy (keep the signed CDN cookie server-side).
function rewriteHlsPlaylist(text, playlistUrl, signCookie) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) {
      out.push(line);
      continue;
    }
    try {
      const u = new URL(t, playlistUrl);
      if (u.protocol === "https:" && edgeAllowed(u.hostname.toLowerCase())) {
        out.push(edgeMediaUrl(u.href, signCookie));
      } else {
        out.push(u.href);
      }
    } catch {
      out.push(line);
    }
  }
  return out.join("\n");
}

// Rewrite a DASH MPD so every segment/init request goes straight to the edge
// media proxy (with the signed cookie baked in). Browser then never has to
// call the slow Node lookup route per segment.
function rewriteDashManifest(text, manifestUrl, signCookie) {
  let baseDir = "";
  try {
    baseDir = new URL(".", manifestUrl).href;
  } catch {
    return text;
  }
  return String(text || "").replace(
    /\b(initialization|media)="([^"]+)"/g,
    (match, attr, val) => {
      if (/^(https?:|data:)/i.test(val)) return match;
      let target;
      try {
        target = new URL(val, baseDir).href;
      } catch {
        return match;
      }
      try {
        const host = new URL(target).hostname.toLowerCase();
        if (!edgeAllowed(host)) return match;
      } catch {
        return match;
      }
      const enc = encodeURIComponent(target)
        .replace(/%24/g, "$")
        .replace(/%2505d/g, "%05d");
      const url = `${EDGE_MEDIA_BASE}?u=${enc}&c=${encodeURIComponent(signCookie || "")}`;
      return `${attr}="${url.replace(/&/g, "&amp;")}"`;
    }
  );
}

async function handleDash(subjectId, se, ep, resolution, file, params, request) {
  if (!safeDashPath(file)) return json({ error: "invalid DASH file" }, 400);

  const lower = file.toLowerCase();
  const baseName = lower.split("/").pop();
  const isM3u8 = baseName.endsWith(".m3u8");
  const isMpd = baseName.endsWith(".mpd");

  // Fast path: the player passes the resolved source URL + signed cookie from
  // /api/stream so the manifest does not depend on a fresh upstream lookup.
  let result = null;
  const suppliedSrc = params.get("src") || "";
  const suppliedCookie = params.get("c") || "";
  if (/^https:\/\//i.test(suppliedSrc)) {
    try {
      const u = new URL(suppliedSrc);
      if (edgeAllowed(u.hostname.toLowerCase())) {
        const resNum = parseInt(resolution, 10) || 0;
        result = {
          sources: [
            {
              kind: isM3u8 ? "hls" : "dash",
              url: u.href,
              sign_cookie: suppliedCookie,
              resolution: resNum ? `${resNum}p` : "Auto",
            },
          ],
        };
      }
    } catch {}
  }
  if (!result) {
    try {
      result = await fetchStreams(String(subjectId), String(se), String(ep));
    } catch (err) {
      return json({ error: `Stream lookup failed: ${err.message || err}` }, 502);
    }
  }

  const candidates = (result.sources || []).filter(
    (s) => s && (s.kind === "dash" || s.kind === "hls") && s.url
  );

  // Virtual HLS master playlist: one variant per H.264 rendition row so
  // hls.js gets real ABR and the quality menu can switch between 1080/720/...
  if (lower === "master.m3u8") {
    const hlsRows = candidates.filter(
      (s) => s.kind === "hls" && (!s.codec || /h264|avc/i.test(String(s.codec)))
    );
    const byRes = new Map();
    for (const s of hlsRows) {
      const r = parseInt(s.resolution, 10) || 0;
      if (!r || byRes.has(r)) continue;
      byRes.set(r, s);
    }
    if (!byRes.size) return json({ error: "No HLS stream for this title" }, 404);
    const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
    for (const r of [...byRes.keys()].sort((a, b) => a - b)) {
      const [w, h, bw] = HLS_LADDER[r] || [
        Math.round((r * 16) / 9),
        r,
        Math.max(400000, r * 5000),
      ];
      lines.push(
        `#EXT-X-STREAM-INF:BANDWIDTH=${bw},RESOLUTION=${w}x${h},CODECS="avc1.640028,mp4a.40.2"`
      );
      lines.push(`${r}p/local.m3u8`);
    }
    return new Response(lines.join("\n") + "\n", {
      status: 200,
      headers: {
        ...CORS,
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "no-store",
      },
    });
  }

  if (!candidates.length) return json({ error: "No adaptive stream for this title" }, 404);

  const wantKind = isM3u8 ? "hls" : "dash";
  const h264Ok = (s) => !s.codec || /h264|avc/i.test(String(s.codec));
  let pool = candidates.filter((s) => s.kind === wantKind && (wantKind !== "hls" || h264Ok(s)));
  if (!pool.length) pool = candidates.filter((s) => s.kind === wantKind);
  if (!pool.length) pool = candidates;

  const wantRes = parseInt(resolution || params.get("resolution") || "0", 10) || 0;
  const ranked = [...pool].sort(
    (a, b) => (parseInt(b.resolution, 10) || 0) - (parseInt(a.resolution, 10) || 0)
  );
  const stream =
    (wantRes > 0 && ranked.find((s) => (parseInt(s.resolution, 10) || 0) === wantRes)) ||
    ranked[0];

  const base = stream.url.replace(/[^/]*$/, "");
  // Manifest/playlist requests go through this function; media segments are
  // resolved against the row's directory and handed to the edge media proxy
  // via redirect so multi-MB segments don't crawl through Node.
  const target = isMpd || isM3u8 ? stream.url : `${base}${file}`;

  if (!isMpd && !isM3u8) {
    const headers = new Headers(CORS);
    headers.set("Location", edgeMediaUrl(target, stream.sign_cookie));
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 302, headers });
  }

  const cdnHeaders = {};
  if (stream.sign_cookie) cdnHeaders.Cookie = stream.sign_cookie;
  const rangeHeader = request.headers.get("Range");
  if (rangeHeader && !isMpd && !isM3u8) cdnHeaders.Range = rangeHeader;

  let upstream;
  try {
    upstream = await cdnFetch(target, cdnHeaders);
  } catch (err) {
    return json(
      { error: "DASH fetch failed", detail: String(err && err.message ? err.message : err) },
      502
    );
  }

  if (upstream.status !== 200 && upstream.status !== 206) {
    let detail = "";
    try {
      detail = (await upstream.text()).slice(0, 160);
    } catch {}
    return json({ error: `DASH CDN returned ${upstream.status}`, detail }, 502);
  }

  const headers = new Headers(CORS);
  headers.set("Content-Type", mediaType(file));
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  headers.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");

  if (isM3u8) {
    const text = await upstream.text();
    const body = rewriteHlsPlaylist(text, stream.url, stream.sign_cookie);
    headers.delete("Accept-Ranges");
    return new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers,
    });
  }

  if (isMpd) {
    const text = await upstream.text();
    const body = rewriteDashManifest(text, stream.url, stream.sign_cookie);
    headers.delete("Accept-Ranges");
    headers.delete("Content-Length");
    headers.delete("Content-Range");
    headers.set("Content-Type", "application/dash+xml");
    return new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers,
    });
  }

  const cl = upstream.headers.get("Content-Length");
  if (cl) headers.set("Content-Length", cl);
  const cr = upstream.headers.get("Content-Range");
  if (cr) headers.set("Content-Range", cr);

  if (request.method === "HEAD") {
    return new Response(null, { status: upstream.status, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

// ══════════════════════════════════════════════════════════════════
// GET /api/subtitle?u=...  — CDN SRT -> WebVTT proxy
//
// Subtitles live on the same locked-down CDN as the video, so the browser
// can't pull them directly. Only allowlisted CDN hosts, only .srt/.vtt,
// converted to WebVTT so <track> can render them.
// ══════════════════════════════════════════════════════════════════

const SUBTITLE_HOSTS = ["hakunaymatata.com", "aoneroom.com"];
const IMAGE_HOSTS = ["aoneroom.com", "moviebox.ph", "tmdb.org", "themoviedb.org"];

async function handleSubtitle(params) {
  const raw = params.get("u");
  if (!raw) return json({ error: "u is required" }, 400);

  let target;
  try {
    target = new URL(raw);
  } catch {
    return json({ error: "invalid url" }, 400);
  }
  if (target.protocol !== "https:") return json({ error: "https only" }, 400);

  const host = target.hostname.toLowerCase();
  const allowed = SUBTITLE_HOSTS.some(
    (h) => host === h || host.endsWith(`.${h}`)
  );
  if (!allowed) return json({ error: "host not allowed" }, 400);

  if (!/\.(srt|vtt)$/i.test(target.pathname)) {
    return json({ error: "unsupported subtitle format" }, 400);
  }

  const resp = await fetch(target.toString(), {
    headers: {
      "User-Agent": UA,
      Referer: "https://mzfi.me/",
      Accept: "*/*",
    },
    redirect: "follow",
  });
  if (!resp.ok) {
    return json({ error: `Subtitle CDN returned ${resp.status}` }, 502);
  }

  const text = await resp.text();
  const vtt = srtToVtt(text);

  return new Response(vtt, {
    status: 200,
    headers: {
      "Content-Type": "text/vtt; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      ...CORS,
    },
  });
}

// ══════════════════════════════════════════════════════════════════
// GET /api/img?u=...  — poster/image proxy
//
// Direct <img> loads from the MovieBox image CDN fail on some networks
// (HTTP/2 protocol errors, hotlink checks). Same-origin proxying keeps the
// grid intact, and the result is cacheable at the edge.
// ══════════════════════════════════════════════════════════════════

async function handleImage(params) {
  const raw = params.get("u");
  if (!raw) return json({ error: "u is required" }, 400);

  let target;
  try {
    target = new URL(raw);
  } catch {
    return json({ error: "invalid url" }, 400);
  }
  if (target.protocol !== "https:") return json({ error: "https only" }, 400);

  const host = target.hostname.toLowerCase();
  const allowed = IMAGE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  if (!allowed) return json({ error: "host not allowed" }, 400);

  // The image CDN is Alibaba OSS — it can resize on the fly. Posters are
  // 2–4K originals otherwise, which is absurd for a 168px card.
  const w = parseInt(params.get("w") || "0", 10);
  const upstream = new URL(target.toString());
  if (w >= 64 && w <= 2400 && !upstream.search && /(^|\.)aoneroom\.com$/.test(host)) {
    upstream.searchParams.set("x-oss-process", `image/resize,w_${w}`);
  }

  const resp = await fetch(upstream.toString(), {
    headers: {
      "User-Agent": UA,
      Referer: `${BASE_URL}/`,
      Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    },
    redirect: "follow",
  });
  if (!resp.ok) {
    return json({ error: `Image CDN returned ${resp.status}` }, resp.status === 404 ? 404 : 502);
  }

  const headers = new Headers(CORS);
  headers.set("Content-Type", resp.headers.get("Content-Type") || "image/jpeg");
  headers.set("Cache-Control", "public, max-age=86400, s-maxage=604800, immutable");
  const len = resp.headers.get("Content-Length");
  if (len) headers.set("Content-Length", len);

  return new Response(resp.body, { status: 200, headers });
}

function srtToVtt(input) {
  const clean = input.replace(/^\uFEFF/, "").replace(/\r/g, "");
  if (/^\s*WEBVTT/.test(clean)) return clean;

  const lines = clean.split("\n");
  const out = [];
  let i = 0;
  const pad = (n) => String(n).padStart(2, "0");

  while (i < lines.length) {
    const line = lines[i].trim();

    if (!line) {
      i++;
      continue;
    }
    // Cue index line — drop it, WebVTT doesn't need it.
    if (/^\d+$/.test(line)) {
      i++;
      continue;
    }

    const m = line.match(
      /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/
    );
    if (!m) {
      i++;
      continue;
    }

    out.push(
      `${pad(m[1])}:${m[2]}:${m[3]}.${m[4].padEnd(3, "0")} --> ` +
        `${pad(m[5])}:${m[6]}:${m[7]}.${m[8].padEnd(3, "0")}`
    );
    i++;
    while (i < lines.length && lines[i].trim() !== "") {
      out.push(lines[i].replace(/<\/?font[^>]*>/gi, ""));
      i++;
    }
    out.push("");
  }

  return `WEBVTT\n\n${out.join("\n")}`;
}

// ══════════════════════════════════════════════════════════════════
// Helpers
// ══════════════════════════════════════════════════════════════════

function json(body, status = 200, opts = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...CORS,
  };
  // Never cache signed stream URLs or TMDB playback resolution; those carry
  // short-lived CDN cookies and must be fetched fresh on every play.
  headers["Cache-Control"] =
    status >= 400 || opts.noStore
      ? "no-store"
      : "public, s-maxage=60, stale-while-revalidate=600";
  return new Response(JSON.stringify(body, null, 2), { status, headers });
}
