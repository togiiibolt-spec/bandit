/**
 * TMDB backend — catalog, search, details, and the playback bridge.
 *
 * TMDB owns discovery (posters, descriptions, cast, seasons, episode lists).
 * Playback still comes from MovieBox, so every play request is resolved by
 * matching the TMDB title against the MovieBox home catalog and returning the
 * subject id + detail path the existing /watch and /api/stream routes need.
 *
 *   GET /tmdb/home
 *   GET /tmdb/browse?type=movie|tv|anime&page=1&genre=28&sort=popularity
 *   GET /tmdb/search?q=batman
 *   GET /tmdb/title/{type}/{id}
 *   GET /tmdb/season/{tvId}/{season}
 *   GET /tmdb/genres
 *   GET /tmdb/play?type=movie|tv&id={tmdbId}&se=&ep=&title=&year=
 *
 * Requires TMDB_API_KEY (v3 key) or TMDB_ACCESS_TOKEN (v4 bearer) in env.
 */

import { getGuestToken } from "./token.js";
import {
  mbDetail,
  mbSeasonInfo,
  mbSearchMobile,
  mbSearchMobileResult,
} from "./mb.js";

const TMDB_BASE_DEFAULT = "https://api.themoviedb.org/3";
const TMDB_IMG = "https://image.tmdb.org/t/p";
const H5_API = "https://moviebox.ph";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ANIME_GENRE = 16;

const searchCache = new Map();

async function mbSearchResult(keyword, env, page = 1, subjectType = 0) {
  const q = String(keyword || "").trim();
  if (!q) return { items: [], limited: false };
  const cacheKey = `${subjectType}|${page}|${q}`;
  const hit = searchCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return { items: hit.items, limited: false };

  const rawRes = await mbSearchMobileResult(q, page, 20, subjectType, env).catch(() => ({
    ok: false,
    items: [],
    limited: false,
  }));
  const raw = rawRes.items || [];
  const items = raw
    .filter((i) => i.subjectId && i.title)
    .map((i) => {
      const norm = normalize(i.title);
      return {
        title: i.title,
        slug: String(i.subjectId),
        subjectId: String(i.subjectId),
        subjectType: i.subjectType,
        year: String(i.releaseDate || "").slice(0, 4),
        norm,
        words: norm.split(" ").filter(Boolean),
      };
    });
  if (items.length) searchCache.set(cacheKey, { at: Date.now(), items });
  return { items, limited: !!rawRes.limited };
}

async function mbSearch(keyword, env, page = 1, subjectType = 0) {
  const res = await mbSearchResult(keyword, env, page, subjectType);
  return res.items;
}

/* ────────────────────────────── credentials ────────────────────────────── */

function credentials(env) {
  const e = env || globalThis.process?.env || {};
  return {
    key: (e.TMDB_API_KEY || e.TMDB_KEY || "").trim(),
    token: (e.TMDB_ACCESS_TOKEN || e.TMDB_BEARER || "").trim(),
    base: (e.TMDB_BASE_URL || "").trim(),
  };
}

class MissingKeyError extends Error {
  constructor() {
    super("TMDB_API_KEY is not configured");
  }
}

async function tmdb(path, params, env) {
  const { key, token } = credentials(env);
  if (!key && !token) throw new MissingKeyError();

  const base = credentials(env).base || TMDB_BASE_DEFAULT;
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, String(v));
  }
  if (!token) url.searchParams.set("api_key", key);

  const res = await fetch(url.toString(), {
    headers: token
      ? { Authorization: `Bearer ${token}`, accept: "application/json" }
      : { accept: "application/json" },
    cf: { cacheTtl: 600, cacheEverything: true },
  });

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 200);
    const err = new Error(`TMDB ${res.status}: ${detail}`);
    err.status = res.status === 401 ? 401 : 502;
    throw err;
  }
  return res.json();
}

/* ────────────────────────────── mapping ────────────────────────────── */

function yearOf(raw) {
  const date = raw.release_date || raw.first_air_date || raw.air_date || "";
  return date ? String(date).slice(0, 4) : null;
}

function mapItem(raw, forcedType) {
  const type =
    forcedType ||
    (raw.media_type === "tv" || (raw.media_type !== "movie" && raw.name && !raw.title) ? "tv" : "movie");
  const id = raw.id;
  return {
    id,
    type,
    slug: `${type}-${id}`,
    name: raw.title || raw.name || raw.original_title || raw.original_name || "Untitled",
    year: yearOf(raw),
    rating: typeof raw.vote_average === "number" && raw.vote_average > 0 ? Number(raw.vote_average.toFixed(1)) : null,
    poster_url: raw.poster_path ? `${TMDB_IMG}/w342${raw.poster_path}` : null,
    backdrop_url: raw.backdrop_path ? `${TMDB_IMG}/w1280${raw.backdrop_path}` : null,
    overview: raw.overview || "",
    badge: type === "tv" ? "Series" : null,
  };
}

function rowFrom(title, items) {
  return { section: title, count: items.length, movies: items };
}

/* ────────────────────────────── endpoints ────────────────────────────── */

const homeCache = { at: 0, value: null };

async function home(params, env) {
  const TTL = 5 * 60 * 1000;
  if (homeCache.value && Date.now() - homeCache.at < TTL) return homeCache.value;

  const [trending, popMovie, topMovie, upcoming, popTv, topTv, animeTv, animeMovie] = await Promise.all([
    tmdb("/trending/all/week", {}, env),
    tmdb("/movie/popular", { page: 1 }, env),
    tmdb("/movie/top_rated", { page: 1 }, env),
    tmdb("/movie/upcoming", { page: 1 }, env),
    tmdb("/tv/popular", { page: 1 }, env),
    tmdb("/tv/top_rated", { page: 1 }, env),
    tmdb("/discover/tv", {
      with_genres: ANIME_GENRE,
      with_original_language: "ja",
      sort_by: "popularity.desc",
      page: 1,
      "vote_count.gte": 20,
    }, env),
    tmdb("/discover/movie", {
      with_genres: ANIME_GENRE,
      with_original_language: "ja",
      sort_by: "popularity.desc",
      page: 1,
      "vote_count.gte": 20,
    }, env),
  ]);

  const mixed = (trending.results || [])
    .filter((r) => r.media_type === "movie" || r.media_type === "tv")
    .map((r) => mapItem(r));

  const rows = [
    rowFrom("Trending this week", mixed),
    rowFrom("Popular movies", (popMovie.results || []).map((r) => mapItem(r, "movie"))),
    rowFrom("Popular series", (popTv.results || []).map((r) => mapItem(r, "tv"))),
    rowFrom("Anime", [
      ...(animeTv.results || []).map((r) => mapItem(r, "tv")),
      ...(animeMovie.results || []).map((r) => mapItem(r, "movie")),
    ]),
    rowFrom("Top rated movies", (topMovie.results || []).map((r) => mapItem(r, "movie"))),
    rowFrom("Top rated series", (topTv.results || []).map((r) => mapItem(r, "tv"))),
    rowFrom("Coming soon", (upcoming.results || []).map((r) => mapItem(r, "movie"))),
  ].filter((r) => r.movies.length);

  const payload = {
    source: "tmdb",
    hero: rows[0]?.movies?.slice(0, 10) || [],
    total_sections: rows.length,
    sections: rows,
  };
  homeCache.value = payload;
  homeCache.at = Date.now();
  return payload;
}

const SORTS = {
  popularity: "popularity.desc",
  rating: "vote_average.desc",
  newest: "primary_release_date.desc",
  oldest: "primary_release_date.asc",
};

async function browse(params, env) {
  const type = (params.get("type") || "movie").toLowerCase();
  const page = Math.max(1, parseInt(params.get("page") || "1", 10));
  const genre = params.get("genre") || "";
  const sort = SORTS[params.get("sort") || "popularity"] || SORTS.popularity;

  const isAnime = type === "anime";
  const mediaType = isAnime || type === "tv" ? "tv" : "movie";

  const query = {
    page,
    sort_by: mediaType === "tv" && sort.startsWith("primary_release_date") ? "first_air_date.desc" : sort,
    "vote_count.gte": sort === SORTS.rating ? 200 : undefined,
  };
  if (genre) query.with_genres = genre;
  if (isAnime) {
    query.with_genres = genre ? `${genre},${ANIME_GENRE}` : String(ANIME_GENRE);
    query.with_original_language = "ja";
  }

  const data = await tmdb(`/discover/${mediaType}`, query, env);
  return {
    source: "tmdb",
    type,
    page,
    total_pages: data.total_pages || 1,
    total_results: data.total_results || 0,
    movies: (data.results || []).map((r) => mapItem(r, mediaType)),
  };
}

/* Raw TMDB passthrough used by the Banoit UI shell. Only read-only GET paths
 * are allowed; the API key stays server-side. */
const RAW_PATH_RE = /^\/[a-z0-9_./-]+$/i;

async function raw(params, env) {
  const p = String(params.get("path") || "").trim();
  if (!p || !RAW_PATH_RE.test(p) || p.includes("..") || p.includes("//")) {
    const err = new Error("Invalid TMDB path");
    err.status = 400;
    throw err;
  }
  const query = {};
  for (const [k, v] of params.entries()) {
    if (k === "path") continue;
    query[k] = v;
  }
  if (!query.language) query.language = "en-US";
  return tmdb(p, query, env);
}

async function trending(params, env) {
  const data = await tmdb("/trending/all/week", {}, env);
  const movies = (data.results || [])
    .filter((r) => r.media_type === "movie" || r.media_type === "tv")
    .map((r) => mapItem(r));
  return { source: "tmdb", page: 1, count: movies.length, movies };
}

async function search(params, env) {
  const q = (params.get("q") || "").trim();
  if (!q) return { query: "", count: 0, movies: [] };
  const page = Math.max(1, parseInt(params.get("page") || "1", 10));
  const data = await tmdb("/search/multi", { query: q, page, include_adult: false }, env);
  const movies = (data.results || [])
    .filter((r) => (r.media_type === "movie" || r.media_type === "tv") && r.poster_path)
    .map((r) => mapItem(r));
  return { source: "tmdb", query: q, page, total_pages: data.total_pages || 1, count: movies.length, movies };
}

const logoCache = new Map();

function pickLogo(images) {
  const logos = (images?.logos || []).filter((l) => l?.file_path && /\.(svg|png)$/i.test(l.file_path));
  if (!logos.length) return null;
  const ranked = [...logos].sort((a, b) => {
    const sa = (a.iso_639_1 === "en" ? 0 : a.iso_639_1 ? 1 : 2) + (a.file_path.endsWith(".svg") ? 0 : 0.5);
    const sb = (b.iso_639_1 === "en" ? 0 : b.iso_639_1 ? 1 : 2) + (b.file_path.endsWith(".svg") ? 0 : 0.5);
    return sa - sb;
  });
  return `${TMDB_IMG}/w500${ranked[0].file_path}`;
}

async function logo(type, id, params, env) {
  const mediaType = type === "tv" ? "tv" : "movie";
  const key = `${mediaType}-${id}`;
  if (logoCache.has(key)) return logoCache.get(key);
  const data = await tmdb(`/${mediaType}/${id}/images`, { include_image_language: "en,null" }, env);
  const result = { source: "tmdb", type: mediaType, id: Number(id), logo_url: pickLogo(data) };
  logoCache.set(key, result);
  return result;
}

async function title(type, id, params, env) {
  const mediaType = type === "tv" ? "tv" : "movie";
  const data = await tmdb(`/${mediaType}/${id}`, {
    append_to_response: "credits,videos,external_ids,recommendations,images",
    include_image_language: "en,null",
  }, env);

  const base = mapItem(data, mediaType);
  const genres = (data.genres || []).map((g) => g.name);
  const cast = (data.credits?.cast || []).slice(0, 12).map((c) => ({
    name: c.name,
    character: c.character || "",
    photo: c.profile_path ? `${TMDB_IMG}/w185${c.profile_path}` : null,
  }));
  const trailer = (data.videos?.results || []).find(
    (v) => v.site === "YouTube" && (v.type === "Trailer" || v.type === "Teaser")
  );

  const seasons =
    mediaType === "tv"
      ? (data.seasons || [])
          .filter((s) => s.season_number > 0 && s.episode_count > 0)
          .map((s) => ({
            season: s.season_number,
            name: s.name,
            episode_count: s.episode_count,
            air_date: s.air_date || null,
            poster_url: s.poster_path ? `${TMDB_IMG}/w342${s.poster_path}` : null,
            overview: s.overview || "",
          }))
      : [];

  const recommendations = (data.recommendations?.results || [])
    .filter((r) => r.poster_path)
    .slice(0, 14)
    .map((r) => mapItem(r, mediaType));

  return {
    source: "tmdb",
    ...base,
    runtime: data.runtime || (data.episode_run_time?.[0] ?? null),
    genres,
    status: data.status || null,
    tagline: data.tagline || "",
    cast,
    logo_url: pickLogo(data.images),
    seasons,
    imdb_id: data.external_ids?.imdb_id || data.imdb_id || null,
    trailer_url: trailer ? `https://www.youtube.com/watch?v=${trailer.key}` : null,
    recommendations,
    first_air_date: data.first_air_date || null,
    release_date: data.release_date || null,
    original_name: data.original_name || data.original_title || "",
    number_of_seasons: data.number_of_seasons || null,
    number_of_episodes: data.number_of_episodes || null,
  };
}

async function season(tvId, seasonNumber, params, env) {
  const data = await tmdb(`/tv/${tvId}/season/${seasonNumber}`, {}, env);
  return {
    source: "tmdb",
    season: data.season_number,
    name: data.name,
    episodes: (data.episodes || []).map((e) => ({
      ep: e.episode_number,
      se: e.season_number,
      name: e.name,
      overview: e.overview || "",
      air_date: e.air_date || null,
      still_url: e.still_path ? `${TMDB_IMG}/w300${e.still_path}` : null,
      runtime: e.runtime || null,
      rating: typeof e.vote_average === "number" ? Number(e.vote_average.toFixed(1)) : null,
    })),
  };
}

async function genres(params, env) {
  const type = params.get("type") === "tv" ? "tv" : "movie";
  const data = await tmdb(`/genre/${type}/list`, {}, env);
  return { source: "tmdb", type, genres: data.genres || [] };
}

/* ─────────────────────── MovieBox playback bridge ─────────────────────── */

const indexCache = { at: 0, items: null, pending: null };
const subjectCache = new Map();

const NUM_WORDS = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10" };
const STOP_WORDS = new Set(["the", "a", "an", "of", "and"]);

function normalize(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, " ")
    .replace(/\((?:[^)]*\b(?:full movie|english|hindi|dub|sub|movie)\b[^)]*)\)/gi, " ")
    .replace(/\b(full movie|full series|complete|english|hindi|tamil|telugu|dub|dubbed|subbed|subtitles?)\b/g, " ")
    .replace(/\bseason\s*\d+\b|\bepisode\s*\d+\b|\bs\d{1,2}(?:\s*-\s*s?\d{1,2})?\b/g, " ")
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/g, (w) => NUM_WORDS[w])
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function coreTokens(words) {
  return words.filter((w) => !STOP_WORDS.has(w));
}

async function movieboxIndex(env) {
  const TTL = 10 * 60 * 1000;
  if (indexCache.items && Date.now() - indexCache.at < TTL) return indexCache.items;
  if (indexCache.pending) return indexCache.pending;

  indexCache.pending = (async () => {
    const res = await fetch(`${H5_API}/wefeed-h5api-bff/home?host=moviebox.ph`, {
      headers: { "User-Agent": UA, accept: "application/json" },
    });
    if (!res.ok) throw new Error(`MovieBox home ${res.status}`);
    const body = await res.json();
    const ops = body?.data?.operatingList || [];
    const seen = new Set();
    const items = [];

    const push = (title, slug) => {
      if (!slug || !title || seen.has(slug)) return;
      const norm = normalize(title);
      if (!norm) return;
      seen.add(slug);
      items.push({ title, norm, slug, words: norm.split(" ") });
    };

    for (const op of ops) {
      for (const s of op.subjects || []) push(s.title || s.name, s.subjectId ? String(s.subjectId) : s.detailPath);
      for (const b of op.banner?.items || []) push(b.title, b.subjectId ? String(b.subjectId) : b.detailPath);
    }

    indexCache.items = items;
    indexCache.at = Date.now();
    indexCache.pending = null;
    return items;
  })();

  try {
    return await indexCache.pending;
  } catch (err) {
    indexCache.pending = null;
    throw err;
  }
}

function splitPart(words) {
  if (words.length >= 2) {
    const a = words[words.length - 2];
    const b = words[words.length - 1];
    if (["part", "pt", "chapter", "vol", "volume"].includes(a) && /^\d{1,2}$/.test(b)) {
      return { base: words.slice(0, -2), num: b };
    }
  }
  return null;
}

function matchScore(queryNorm, queryWords, item, year) {
  if (!queryNorm) return 0;
  const itemWords = item.words || String(item.norm || "").split(" ").filter(Boolean);
  const compact = (s) => String(s || "").replace(/ /g, "");

  let score;
  let exactTitle = false;
  if (item.norm === queryNorm || compact(item.norm) === compact(queryNorm)) {
    score = 1;
    exactTitle = true;
  } else {
    // Compare meaningful words only (articles/prepositions ignored so
    // "The Odyssey" and "Odyssey" are the same title, not two films).
    const q = [...new Set(coreTokens(queryWords))];
    const it = [...new Set(coreTokens(itemWords))];
    if (!q.length) q.push(...new Set(queryWords));
    if (!it.length) it.push(...new Set(itemWords));
    const iSet = new Set(it);
    const qSet = new Set(q);

    const qPart = splitPart(q);
    const iPart = splitPart(it);
    const qBase = qPart ? qPart.base : q;
    const iBase = iPart ? iPart.base : it;
    // Word order matters: "Avengers: Doomsday" is not "Doomsday Avengers".
    const sameBase =
      qBase.length > 0 &&
      iBase.length > 0 &&
      qBase.length === iBase.length &&
      qBase.every((w, i) => w === iBase[i]);

    if (sameBase && !qPart && !iPart) {
      // Stopword-only difference: "The Matrix" vs "Matrix".
      score = 0.97;
    } else if (sameBase && qPart && iPart && qPart.num === iPart.num) {
      // Same installment written differently: "Part Two" vs "Part 2".
      score = 0.98;
    } else if (sameBase && !qPart && iPart && iPart.num === "1") {
      // First installments are often listed with "Part One"/"Part 1":
      // TMDB "Dune" (2021) -> MovieBox "Dune: Part One". Year decides.
      score = 0.95;
    } else if (sameBase && qPart && !iPart) {
      // MovieBox dropped the part number; weak match, year still has to agree.
      score = 0.78;
    } else if (sameBase && qPart && iPart) {
      // Different installment: "Part One" must never answer "Part Two".
      score = 0.35;
    } else {
      const common = q.filter((w) => iSet.has(w)).length;
      const coverage = common / Math.max(1, q.length);
      const precision = common / Math.max(1, it.length);
      const missing = q.filter((w) => !iSet.has(w));
      const extra = it.filter((w) => !qSet.has(w));

      score = 0.6 * coverage + 0.4 * precision;

      // Same words in a different order are a different title:
      // "Avengers: Doomsday" must never answer "Doomsday Avengers".
      if (!missing.length && !extra.length) score = 0.3;
      // Every missing title word matters: "Dune Part Two" vs "Dune".
      if (missing.length) {
        score *= missing.length === 1 && q.length >= 4 ? 0.72 : 0.4;
      }
      // Extra words on the MovieBox side mean a different film:
      // "Dune" must never answer "Dune World" or "The Odyssey: The Real Story".
      if (extra.length) score *= 0.45;
      if (q.length && !iSet.has(q[0])) score *= 0.5;
    }
  }

  // Year is a hard discriminator: Dune (2021) must not answer the 1984 film,
  // and a title with the wrong year gets pushed toward the picker instead.
  const qYear = parseInt(String(year || "").slice(0, 4), 10);
  const iYear = parseInt(String(item.year || "").slice(0, 4), 10);
  if (qYear && iYear) {
    const diff = Math.abs(qYear - iYear);
    if (diff === 0) score = Math.min(1, score + 0.04);
    // One year off is only forgivable when the title itself is a word-for-word
    // match. "The Odyssey" must not answer "Odyssey" (2025), a different film.
    else if (diff === 1) score = exactTitle ? Math.max(0, score - 0.02) : score * 0.45;
    else score *= 0.35;
  } else if (qYear && !iYear) {
    score *= 0.85;
  } else if (year && String(item.slug || "").includes(String(year))) {
    score += 0.03;
  }
  // Prefer the original release over a language-dub/version variant when both exist.
  if (
    /\[[^\]]*(?:hindi|tamil|telugu|bengali|urdu|punjabi|malayalam|kannada|marathi|gujarati|french|fran[cç]aise|spanish|espa[nñ]ol|english|indonesian|malay|filipino|tagalog|thai|vietnamese|korean|japanese|portuguese|russian|arabic|turkish|german|italian|polish|dub|sub|version)[^\]]*\]/i.test(
      item.title || ""
    )
  ) {
    score *= 0.94;
  }
  return Math.max(0, Math.min(1, score));
}

async function resolveSubjectId(slug, env) {
  const raw = String(slug || "").trim();
  if (/^\d+$/.test(raw)) return raw;
  // Legacy detailPath slug (title-<shortId>): look the title up on the
  // signed search endpoint and take the closest match.
  const guess = raw.replace(/-[A-Za-z0-9]{6,}$/, "").replace(/-/g, " ").trim();
  if (!guess) return null;
  const normGuess = normalize(guess);
  const hits = await mbSearchMobile(guess, 1, 20, 0, env).catch(() => []);
  const exact = hits.find((h) => normalize(h.title) === normGuess);
  const best = exact || hits[0];
  return best?.subjectId ? String(best.subjectId) : null;
}

async function movieboxSubject(detailPath, env) {
  const cacheKey = String(detailPath || "");
  const cached = subjectCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.value;

  const subjectId = await resolveSubjectId(cacheKey, env);
  if (!subjectId) throw new Error("MovieBox subject not found");
  const data = await mbDetail(subjectId, env);
  if (!data) throw new Error("MovieBox detail failed");

  let seasons = [];
  if (Number(data.subjectType) === 2 || data.seNum || data.season) {
    const info = await mbSeasonInfo(subjectId, env).catch(() => null);
    seasons = (info?.seasons || []).map((s) => ({
      season: s.se,
      episode_count: s.maxEp || 0,
    }));
  }

  const resolvedId = data.subjectId ? String(data.subjectId) : subjectId;
  const value = {
    subjectId: resolvedId,
    seasons,
    dubs: data.dubs || [],
    title: data.title || null,
  };
  // Don't pin an empty/partial dub list for 10 minutes.
  if (value.dubs.length) subjectCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

/* ─────────────────────── MovieBox catalog / playback bridge ─────────────────────── */

/* The public web catalog lives behind /filter. channelId: 1 = movies,
   2 = series, 1006 = animation. Pages hold ~36 items. */
const MB_CHANNELS = { movie: 1, tv: 2, anime: 1006 };
const listCache = new Map();
const listPending = new Map();

async function mbHeaders(env, force = false) {
  const token = await getGuestToken(env, force);
  return {
    "User-Agent": UA,
    accept: "application/json",
    Referer: `${H5_API}/`,
    "X-Request-Lang": "en",
    "X-Client-Info": '{"timezone":"UTC"}',
    "x-no-high-risk-restrict": "0",
    Authorization: `Bearer ${token}`,
  };
}

async function mbFilterPage(opts, env) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts)) {
    if (v === undefined || v === null || v === "") continue;
    qs.set(k, String(v));
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = await mbHeaders(env, attempt > 0);
    if (!headers.Authorization || headers.Authorization === "Bearer ") return [];
    const res = await fetch(`${H5_API}/wefeed-h5api-bff/filter?${qs.toString()}`, { headers });
    if ((res.status === 429 || res.status === 401) && attempt === 0) continue;
    if (!res.ok) return [];
    const body = await res.json();
    return body?.data?.subjectList?.items || [];
  }
  return [];
}

function asIndexItem(raw) {
  if (!raw?.subjectId || !raw.title) return null;
  const norm = normalize(raw.title);
  if (!norm) return null;
  return {
    title: raw.title,
    slug: String(raw.subjectId),
    subjectId: String(raw.subjectId),
    subjectType: raw.subjectType,
    year: String(raw.releaseDate || "").slice(0, 4),
    norm,
    words: norm.split(" ").filter(Boolean),
  };
}

async function mbPool(key, pages, env) {
  const TTL = 20 * 60 * 1000;
  const hit = listCache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.items;
  if (listPending.has(key)) return listPending.get(key);

  const job = (async () => {
    const batches = await Promise.all(
      pages.map((opts) => mbFilterPage(opts, env).catch(() => []))
    );
    const items = batches.flat().map(asIndexItem).filter(Boolean);
    listCache.set(key, { at: Date.now(), items });
    listPending.delete(key);
    return items;
  })();

  listPending.set(key, job);
  try {
    return await job;
  } catch {
    listPending.delete(key);
    return [];
  }
}

/* Every title MovieBox has for a given year — the strongest signal we have. */
function mbYearPool(channelId, year, env, pageCount = 6) {
  const pages = Array.from({ length: pageCount }, (_, i) => ({
    channelId,
    year,
    page: i + 1,
  }));
  return mbPool(`year:${channelId}:${year}:${pageCount}`, pages, env);
}

/* The most popular rows of a channel, used when the year is unknown/wrong. */
function mbChannelPool(channelId, env, pageCount = 8) {
  const pages = Array.from({ length: pageCount }, (_, i) => ({
    channelId,
    page: i + 1,
  }));
  return mbPool(`channel:${channelId}:${pageCount}`, pages, env);
}

async function catalog(params, env) {
  const type = params.get("type") || "movie";
  const channelId = Number(params.get("channel")) || MB_CHANNELS[type] || MB_CHANNELS.movie;
  const page = Math.max(1, parseInt(params.get("page") || "1", 10));

  const raw = await mbFilterPage(
    {
      channelId,
      page,
      year: params.get("year") || "",
      genre: params.get("genre") || "",
      country: params.get("country") || "",
      sort: params.get("sort") || "",
    },
    env
  );

  const items = raw
    .filter((i) => i.subjectId && i.title)
    .map((i) => ({
      title: i.title,
      slug: String(i.subjectId),
      subject_id: String(i.subjectId),
      type: i.subjectType === 2 ? "tv" : "movie",
      year: String(i.releaseDate || "").slice(0, 4) || null,
      genre: i.genre || null,
      rating: i.imdbRatingValue || null,
      poster_url: i.cover?.url ? `/api/img?url=${encodeURIComponent(i.cover.url)}` : null,
      watch: `/watch/${i.subjectId}?detail_path=${i.subjectId}&se=0&ep=0`,
    }));

  return {
    source: "moviebox",
    type,
    channel: channelId,
    page,
    count: items.length,
    has_more: raw.length >= 20,
    items,
  };
}

/* Keyword-search hits, offered to the UI when automatic matching fails so the
   user can pick the right MovieBox title themselves. */
function suggestions(searchHits, ranked) {
  const seen = new Set();
  const out = [];
  for (const item of [...searchHits, ...ranked.map((r) => r.item)]) {
    if (!item?.slug || seen.has(item.slug)) continue;
    seen.add(item.slug);
    out.push({
      name: item.title,
      slug: item.slug,
      subject_id: item.subjectId ? String(item.subjectId) : null,
      year: item.year || null,
      type: item.subjectType === 2 ? "tv" : "movie",
    });
    if (out.length >= 12) break;
  }
  return out;
}

/* Force a specific MovieBox title (used by the "change match" picker). */
async function resolveSlug(slug, type, se, ep, env, poster) {
  const subject = await movieboxSubject(slug, env);
  if (!subject.subjectId) {
    return { available: false, reason: "subject_not_found", match: { slug } };
  }
  const realSeasons = subject.seasons.filter((s) => s.episode_count > 0);
  const sid = String(subject.subjectId);
  const query = new URLSearchParams({ detail_path: sid, se: String(se), ep: String(ep) });
  return {
    available: true,
    source: "moviebox",
    manual: true,
    match: { name: subject.title || slug, slug: sid, score: 1, candidates: [] },
    subject_id: sid,
    detail_path: sid,
    is_series: realSeasons.length > 0,
    seasons: realSeasons,
    dubs: subject.dubs,
    poster_url: poster || null,
    watch: `/watch/${sid}?${query.toString()}`,
    stream_api: `/api/stream/${sid}?${query.toString()}`,
  };
}

async function play(params, env) {
  const type = params.get("type") === "tv" ? "tv" : "movie";
  const tmdbId = params.get("id");
  const se = params.get("se") || "0";
  const ep = params.get("ep") || "0";

  // Manual override: the user picked a MovieBox title by hand.
  const manualSlug = (params.get("slug") || "").trim();
  if (manualSlug) return resolveSlug(manualSlug, type, se, ep, env, params.get("poster") || null);

  // Source title text: prefer the client's (already fetched from TMDB), else fetch.
  let titleText = (params.get("title") || "").trim();
  let year = (params.get("year") || "").trim();
  let imdb = (params.get("imdb") || "").trim();
  let poster = null;

  if (!titleText || !year) {
    try {
      const info = await tmdb(`/${type}/${tmdbId}`, {}, env);
      titleText = titleText || info.title || info.name || "";
      year = year || yearOf(info) || "";
      imdb = imdb || info.imdb_id || "";
      poster = info.poster_path ? `${TMDB_IMG}/w342${info.poster_path}` : null;
    } catch (err) {
      if (err instanceof MissingKeyError) {
        return { available: false, reason: "tmdb_key_missing", query: { title: titleText, year } };
      }
    }
  }

  const queryNorm = normalize(titleText);
  const queryWords = queryNorm.split(" ").filter(Boolean);
  const altNorm = normalize((params.get("alt") || "").trim());
  const altWords = altNorm.split(" ").filter(Boolean);

  const rank = (items) => {
    const best = new Map();
    for (const item of items) {
      if (!item || !item.slug) continue;
      const score = matchScore(queryNorm, queryWords, item, year);
      const altScore = altNorm ? matchScore(altNorm, altWords, item, year) : 0;
      let final = Math.max(score, altScore);
      // 6 is MovieBox's music/cover bucket — never answer a film request with it.
      if (item.subjectType === 6) final *= 0.45;
      if (type === "movie" && item.subjectType === 2) final *= 0.85;
      if (type === "tv" && item.subjectType === 1) final *= 0.85;
      const prev = best.get(item.slug);
      if (!prev || final > prev.score) best.set(item.slug, { item, score: final });
    }
    return [...best.values()].sort((a, b) => b.score - a.score);
  };

  const channels = type === "tv" ? [MB_CHANNELS.tv, MB_CHANNELS.anime] : [MB_CHANNELS.movie, MB_CHANNELS.anime];
  const subjectType = type === "tv" ? 2 : 1;

  // Search every sensible spelling: full title, original title, the title
  // without a leading article, the main title before the colon, the tail after
  // the colon ("Part Two"), and the punctuation-free form.
  const variants = new Set([titleText, params.get("alt") || ""]);
  const bare = titleText.replace(/^(the|a|an)\s+/i, "");
  const parts = titleText.split(":").map((s) => s.trim()).filter(Boolean);
  if (bare && bare !== titleText) variants.add(bare);
  if (parts[0] && parts[0].length >= 3 && parts[0] !== titleText) variants.add(parts[0]);
  if (parts.length > 1 && parts[parts.length - 1].length >= 3) variants.add(parts[parts.length - 1]);
  variants.add(titleText.replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim());
  const searchQueries = [...variants].filter(Boolean);

  // The signed mobile search endpoint caps calls (20/window), so spend the
  // budget carefully: one full-title lookup (subjectType 0 returns every
  // type), then at most two spelling fallbacks only if the match is weak.
  const searchHits = [];
  let searchLimited = false;
  let searchTried = 0;
  const runSearch = async (q) => {
    if (!q || searchLimited || searchTried >= 3) return [];
    searchTried++;
    const res = await mbSearchResult(q, env, 1, 0).catch(() => ({ items: [], limited: false }));
    if (res.limited) searchLimited = true;
    searchHits.push(...res.items);
    return res.items;
  };

  await runSearch(titleText);
  let pools = [...searchHits];
  let ranked = rank(pools);

  if ((ranked[0]?.score || 0) < 0.7) {
    for (const q of searchQueries.slice(1)) {
      if (searchLimited || searchTried >= 3) break;
      const items = await runSearch(q);
      if (!items.length) continue;
      pools.push(...items);
      ranked = rank(pools);
      if ((ranked[0]?.score || 0) >= 0.7) break;
    }
  }

  // Fallback to MovieBox's public filter index when keyword search misses
  // (e.g. restricted search quota or an oddly formatted release).
  if ((ranked[0]?.score || 0) < 0.7) {
    const yearPools = year
      ? await Promise.all(channels.map((c) => mbYearPool(c, year, env, 4).catch(() => [])))
      : [];
    pools = [...pools, ...yearPools.flat()];
    ranked = rank(pools);
  }

  // Widen the net: neighbouring release years and the channel front rows.
  // MovieBox dates re-releases differently, so +/-1 year catches a lot.
  if ((ranked[0]?.score || 0) < 0.7) {
    const years = year ? [Number(year) - 1, Number(year) + 1].filter((y) => y > 1900) : [];
    const [channelPools, ...nearPools] = await Promise.all([
      Promise.all(channels.map((c) => mbChannelPool(c, env, 4).catch(() => []))),
      ...years.flatMap((y) => channels.map((c) => mbYearPool(c, String(y), env, 3).catch(() => []))),
    ]);
    pools = [...pools, ...channelPools.flat(), ...nearPools.flat()];
    ranked = rank(pools);
  }

  ranked = ranked.slice(0, 8);

  const best = ranked[0];
  // 0.55 is the "probably the same film" floor. Below that the picker in the
  // player takes over, so a borderline match is still better than a dead end.
  if (!best || best.score < 0.55) {
    return {
      available: false,
      reason: "not_on_moviebox",
      query: { title: titleText, year, imdb, type },
      candidates: ranked.map((r) => ({ name: r.item.title, slug: r.item.slug, score: Number(r.score.toFixed(2)) })),
      suggestions: suggestions(searchHits, ranked),
    };
  }

  const subject = await movieboxSubject(best.item.slug, env);
  if (!subject.subjectId) {
    return {
      available: false,
      reason: "subject_not_found",
      match: { name: best.item.title, slug: best.item.slug, score: Number(best.score.toFixed(2)) },
      suggestions: suggestions(searchHits, ranked),
    };
  }

  const detailPath = subject.subjectId;
  const realSeasons = subject.seasons.filter((s) => s.episode_count > 0);
  const query = new URLSearchParams({ detail_path: detailPath, se: String(se), ep: String(ep) });

  return {
    available: true,
    source: "moviebox",
    match: {
      name: best.item.title,
      slug: detailPath,
      score: Number(best.score.toFixed(2)),
      weak: best.score < 0.72,
      candidates: ranked.slice(1).map((r) => ({ name: r.item.title, slug: r.item.slug, score: Number(r.score.toFixed(2)) })),
    },
    candidates: ranked.slice(1, 7).map((r) => ({
      name: r.item.title,
      slug: r.item.slug,
      year: r.item.year || null,
      score: Number(r.score.toFixed(2)),
    })),
    suggestions: suggestions(searchHits, ranked),
    subject_id: subject.subjectId,
    detail_path: detailPath,
    is_series: realSeasons.length > 0,
    seasons: realSeasons,
    dubs: subject.dubs,
    poster_url: poster,
    watch: `/watch/${subject.subjectId}?${query.toString()}`,
    stream_api: `/api/stream/${subject.subjectId}?${query.toString()}`,
  };
}

/* ────────────────────────────── router ────────────────────────────── */

function tmdbJson(body, status = 200, opts = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control":
        status >= 400 || opts.noStore
          ? "no-store"
          : "public, s-maxage=120, stale-while-revalidate=900",
    },
  });
}

export async function handleTMDb(pathname, params, env) {
  try {
    if (pathname === "/tmdb/home") return tmdbJson(await home(params, env));
    if (pathname === "/tmdb/raw") return tmdbJson(await raw(params, env));
    if (pathname === "/tmdb/trending") return tmdbJson(await trending(params, env));
    if (pathname === "/tmdb/browse") return tmdbJson(await browse(params, env));
    if (pathname === "/tmdb/search") return tmdbJson(await search(params, env));
    if (pathname === "/tmdb/genres") return tmdbJson(await genres(params, env));
    if (pathname === "/tmdb/play") return tmdbJson(await play(params, env), 200, { noStore: true });
    if (pathname === "/tmdb/catalog") return tmdbJson(await catalog(params, env));

    let m = pathname.match(/^\/tmdb\/title\/(movie|tv)\/(\d+)$/);
    if (m) return tmdbJson(await title(m[1], m[2], params, env));

    m = pathname.match(/^\/tmdb\/logo\/(movie|tv)\/(\d+)$/);
    if (m) return tmdbJson(await logo(m[1], m[2], params, env));

    m = pathname.match(/^\/tmdb\/season\/(\d+)\/(\d+)$/);
    if (m) return tmdbJson(await season(m[1], m[2], params, env));

    return tmdbJson({ error: "Not found" }, 404);
  } catch (err) {
    if (err instanceof MissingKeyError) {
      return tmdbJson(
        {
          error: "TMDB_API_KEY is not configured",
          hint: "Add TMDB_API_KEY (v3) or TMDB_ACCESS_TOKEN (v4 bearer) to the environment and redeploy.",
        },
        503
      );
    }
    return tmdbJson({ error: err.message || "TMDB request failed" }, err.status || 502);
  }
}
