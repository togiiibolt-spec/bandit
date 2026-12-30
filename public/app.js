"use strict";
/* ========== asset paths ========== */
const LOGO = "assets/logo.png";
const ART = {
  dcBan: "assets/art-dcBan.webp",
  castle: "assets/art-castle.webp",
  cnBan: "assets/art-cnBan.webp",
  doom: "assets/art-doom.webp",
  marvel: "assets/art-marvel.webp",
  dc: "assets/art-dc.webp",
  hp: "assets/art-hp.webp",
  cn: "assets/art-cn.webp",
  avengers: "assets/art-avengers.webp",
  dcHead: "assets/art-dcHead.webp",
  hpHead: "assets/art-hpHead.webp",
  cnHead: "assets/art-cnHead.webp",
};
const PICS = Array.from({ length: 8 }, (_, i) => `assets/pic${i}.webp`);
const IMG = "https://image.tmdb.org/t/p/";
const API_BASE = String(window.__BANDIT_API_BASE__ || "").replace(/\/+$/, "");
const STREAM_BASE = String(window.__BANDIT_STREAM_BASE__ || "").replace(/\/+$/, "");
const API_BASES = [API_BASE];
for (const raw of Array.isArray(window.__BANDIT_API_FALLBACKS__) ? window.__BANDIT_API_FALLBACKS__ : []) {
  const b = String(raw || "").replace(/\/+$/, "");
  if (b && !API_BASES.includes(b)) API_BASES.push(b);
}

/* Retry transient network errors (QUIC resets, cold edge) for API GETs and
   rotate across mirror bases when the primary host is unreachable. */
async function apiFetch(url, opts = {}, tries = 4) {
  let last = null;
  const total = Math.max(tries, API_BASES.length);
  for (let i = 0; i < total; i++) {
    const base = API_BASES[i % API_BASES.length];
    let target = url;
    if (url.startsWith(API_BASE)) target = base + url.slice(API_BASE.length);
    try {
      const r = await fetch(target, opts);
      if (r.ok || r.status < 500) return r;
      last = r;
    } catch (e) {
      last = e;
    }
    if (i < total - 1) await new Promise((res) => setTimeout(res, 250 * ((i % 2) + 1)));
  }
  if (last instanceof Error) throw last;
  return last;
}

/* Playback JSON fetch that tries every mirror host and validates the payload
   itself (e.g. available:true / non-empty sources). */
async function apiFetchEach(pathQuery, init = {}, check = null) {
  let last = { ok: false, data: {}, status: 0 };
  for (let round = 0; round < 2; round++) {
    for (const base of API_BASES) {
      try {
        const r = await fetch(base + pathQuery, init);
        const data = await r.json().catch(() => ({}));
        last = { ok: r.ok, data, status: r.status, base };
        if (r.ok && data && (!check || check(data))) return last;
        if (r.status >= 400 && r.status < 500 && r.status !== 429 && !check) return last;
      } catch (e) {
        last = { ok: false, data: {}, status: 0, base, err: e };
      }
    }
    if (round === 0) await new Promise((res) => setTimeout(res, 350));
  }
  return last;
}

/* ========== TMDB client (proxied through the Bandit backend) ========== */
const cache = new Map();
function tmdb(path, params = {}) {
  const q = new URLSearchParams({ path });
  Object.entries({ language: "en-US", ...params }).forEach(([k, v]) => {
    if (v !== "" && v != null) q.set(k, v);
  });
  const url = `${API_BASE}/tmdb/raw?${q.toString()}`;
  if (!cache.has(url)) {
    cache.set(
      url,
      apiFetch(url)
        .then((r) => {
          if (!r.ok) throw new Error(r.status === 401 ? "TMDB rejected the API key" : "TMDB error " + r.status);
          return r.json();
        })
        .catch((e) => {
          cache.delete(url);
          throw e;
        })
    );
  }
  return cache.get(url);
}
const known = new Map(); // every title seen, used for typo matching
function item(r, type) {
  const t = r.media_type || type || (r.title ? "movie" : "tv");
  if (t !== "movie" && t !== "tv") return null;
  const x = {
    type: t,
    id: r.id,
    title: r.title || r.name || "Untitled",
    poster: r.poster_path || "",
    backdrop: r.backdrop_path || "",
    year: +(r.release_date || r.first_air_date || "").slice(0, 4) || 0,
    vote: Math.round((r.vote_average || 0) * 10) / 10,
    overview: r.overview || "",
    genres: r.genre_ids || (r.genres || []).map((g) => g.id),
    pop: r.popularity || 0,
    date: r.release_date || r.first_air_date || "",
  };
  x.key = t + ":" + x.id;
  known.set(x.key, x);
  return x;
}
const items = (d, type) =>
  (d.results || []).map((r) => item(r, type)).filter((x) => x && (x.poster || x.backdrop) && (!me().kids || kidSafe(x)));
const kidSafe = (x) =>
  x.genres.some((g) => [16, 10751, 10762].includes(g)) && !x.genres.some((g) => [27, 80, 53, 10752].includes(g));
const list = (path, params, type) => tmdb(path, params).then((d) => items(d, type));
const uniq = (a) => [...new Map(a.filter(Boolean).map((x) => [x.key, x])).values()];

/* genre name -> [movie ids, tv ids] */
const G = {
  Action: [28, 10759],
  Adventure: [12, 10759],
  Animation: [16, 16],
  Comedy: [35, 35],
  Crime: [80, 80],
  Documentary: [99, 99],
  Drama: [18, 18],
  Family: [10751, 10751],
  Fantasy: [14, 10765],
  Horror: [27, 0],
  Mystery: [9648, 9648],
  Romance: [10749, 0],
  "Sci-Fi": [878, 10765],
  Thriller: [53, 0],
  War: [10752, 10768],
  Western: [37, 37],
};
const GENRES = Object.keys(G);
const genreName = (id) => GENRES.find((g) => G[g].includes(id));

function discover(type, f = {}) {
  const p = { include_adult: false, page: f.page || 1, sort_by: "popularity.desc" },
    m = type === "movie",
    date = m ? "primary_release_date" : "first_air_date";
  if (f.genres?.length) {
    const ids = f.genres.map((g) => G[g][m ? 0 : 1]);
    if (ids.some((i) => !i)) return Promise.resolve([]);
    p.with_genres = ids.join(",");
  }
  if (f.sort === "score") {
    p.sort_by = "vote_average.desc";
    p["vote_count.gte"] = m ? 1500 : 500;
  }
  if (f.sort === "year") {
    p.sort_by = date + ".desc";
    p[date + ".lte"] = new Date().toISOString().slice(0, 10);
    p["vote_count.gte"] = 20;
  }
  if (f.from) {
    p[date + ".gte"] = f.from + "-01-01";
    p[date + ".lte"] = f.to + "-12-31";
  }
  if (f.max) p["with_runtime.lte"] = f.max;
  if (f.lang) p.with_original_language = f.lang;
  return list("/discover/" + type, p, type);
}
const HUBS = {
  marvel: { name: "Marvel", brand: true, icon: ART.marvel, head: ART.marvel, banners: [ART.doom, ART.avengers], companies: "420|7505", avengers: 86311 },
  dc: { name: "DC", brand: true, icon: ART.dc, head: ART.dcHead, banners: [ART.dcBan], companies: "429|9993|128064|184898" },
  hp: { name: "Harry Potter", brand: true, icon: ART.hp, head: ART.hpHead, banners: [ART.castle] },
  cn: { name: "Cartoon Network", brand: true, icon: ART.cn, head: ART.cnHead, banners: [ART.cnBan], network: 56 },
  movies: { name: "Movies", hue: 255, type: ["movie"] },
  series: { name: "Series", hue: 215, type: ["tv"] },
  anime: { name: "Anime", hue: 335, type: ["tv", "movie"], f: { genres: ["Animation"], lang: "ja" } },
  kdrama: { name: "K-Drama", hue: 175, type: ["tv"], f: { genres: ["Drama"], lang: "ko" } },
  family: { name: "Family", hue: 35, type: ["movie", "tv"], f: { genres: ["Family"] } },
};
const mix = (a, b) => uniq(Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i]]).flat());
async function both(types, f) {
  const r = await Promise.all(types.map((t) => discover(t, f)));
  return mix(r[0], r[1] || []);
}

/* ========== browser database (profiles, lists, progress) ========== */
const KEY = "vily.db.v2";
const profile = (id, name, color) => ({ id, name, color, list: [], likes: {}, seen: [], progress: {}, recent: [] });
const fresh = () => ({ current: "p1", videos: {}, profiles: [profile("p1", "You", "#55555a")] });
const AVATARS = ["#55555a", "#8a6d2f", "#2f6d62", "#8a3b3b", "#3b5f8a"];
let DB;
try {
  DB = JSON.parse(localStorage.getItem(KEY)) || fresh();
} catch (e) {
  DB = fresh();
}
DB.profiles.forEach((p) => {
  if (!AVATARS.includes(p.color)) p.color = AVATARS[0];
});
const save = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(DB));
  } catch (e) {}
};
const me = () => DB.profiles.find((p) => p.id === DB.current) || DB.profiles[0];
const slim = (x) => ({ key: x.key, type: x.type, id: x.id, title: x.title, poster: x.poster, backdrop: x.backdrop, year: x.year, vote: x.vote, genres: x.genres, overview: "" });
function toggleList(x) {
  const l = me().list,
    i = l.findIndex((y) => y.key === x.key);
  i < 0 ? l.unshift(slim(x)) : l.splice(i, 1);
  save();
  return i < 0;
}
function seen(x) {
  const p = me();
  p.seen = [slim(x), ...p.seen.filter((y) => y.key !== x.key)].slice(0, 20);
  save();
}
function remember(q) {
  q = (q || "").trim();
  if (q.length < 2) return;
  const p = me();
  p.recent = [q, ...p.recent.filter((r) => r.toLowerCase() !== q.toLowerCase())].slice(0, 6);
  save();
}

/* ========== helpers ========== */
const $ = (s, r = document) => r.querySelector(s),
  app = $("#app");
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const IC = {
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/>',
  mark: '<path d="M6 4h12v17l-6-4-6 4z"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
};
const icon = (n) => `<svg viewBox="0 0 24 24">${IC[n]}</svg>`;
let toastT;
function toast(t) {
  const e = $("#toast");
  e.textContent = t;
  e.classList.add("on");
  clearTimeout(toastT);
  toastT = setTimeout(() => e.classList.remove("on"), 2000);
}
const img = (path, size, alt = "") => (path ? `<img loading="lazy" alt="${esc(alt)}" src="${IMG}${size}${path}">` : `<div class="ph">${esc(alt || "No image")}</div>`);
function card(x, o = {}) {
  known.set(x.key, known.get(x.key) || x);
  const pic = o.wide ? img(x.backdrop || x.poster, "w500", x.title) : img(x.poster, "w342", x.title);
  return `<button class="card ${o.wide ? "w" : ""}" data-go="title/${x.type}/${x.id}" aria-label="${esc(x.title)}">${pic}${x.year === new Date().getFullYear() ? '<i class="tag">New</i>' : ""}<span class="dot" role="button" data-menu="${x.key}" aria-label="Options">⋮</span>${o.extra || ""}</button>`;
}
const row = (title, inner, cls = "", more = "") =>
  inner
    ? `<section><h2>${title}${more ? `<small data-go="${more}">See all ›</small>` : ""}</h2><div class="rw"><button class="arr" data-scroll="-1" style="left:0" aria-label="Scroll left">‹</button><div class="row ${cls}">${inner}</div><button class="arr" data-scroll="1" style="right:0" aria-label="Scroll right">›</button></div></section>`
    : "";
const cards = (l, o) => (l || []).map((x) => card(x, o)).join("");
const grid = (l) => `<div class="grid">${cards(l)}</div>`;
const LABEL = { Family: "Kids & Family" };
const tile = (g) => `<button class="tile" data-go="genre/${g}"><span>${LABEL[g] || g}</span></button>`;
const genreRow = () => row("Browse by Genre", GENRES.map(tile).join(""));
function categories() {
  app.innerHTML = `<div class="page"><h2>Categories</h2><div class="tiles">${GENRES.map(tile).join("")}</div></div>`;
}
const hubRow = () =>
  row(
    "Explore",
    Object.entries(HUBS)
      .filter(([, h]) => h.brand)
      .map(([k, h]) =>
        h.brand
          ? `<button class="circ pic" data-go="hub/${k}" aria-label="${h.name}"><img src="${h.icon}" alt="${h.name}"></button>`
          : `<button class="circ" data-go="hub/${k}">${h.name}</button>`
      )
      .join("")
  );
const skeleton = () => '<div class="page"><div class="skel" style="height:50vh"></div><div class="skel"></div></div>';
const message = (t, retry) =>
  `<div class="page empty">${t}<div class="btns" style="justify-content:center">${retry ? '<button class="btn p" data-act="retry">Try again</button>' : ""}<button class="btn" data-go="home">Home</button></div></div>`;
const hm = (m) => (m ? (m >= 60 ? `${m / 60 | 0}h ` : "") + (m % 60) + "m" : "");

/* title logo artwork from TMDB, falls back to text */
async function logoPath(x, data) {
  const d = data || (await tmdb(`/${x.type}/${x.id}/images`, { language: "", include_image_language: "en,null" }));
  const l = d.logos || [];
  return (l.find((i) => i.iso_639_1 === "en" && !/\.svg$/.test(i.file_path)) || l.find((i) => !/\.svg$/.test(i.file_path)))?.file_path || "";
}
const titleArt = (x, logo, tag = "div") => (logo ? `<${tag}><img class="lg" src="${IMG}w500${logo}" alt="${esc(x.title)}"></${tag}>` : `<${tag} class="tl">${esc(x.title)}</${tag}>`);

function header() {
  const p = me();
  $("#hd").innerHTML = `<button class="ib" data-act="menu" aria-label="Menu">${icon("menu")}</button><button class="logo" data-go="home" aria-label="Banoit home"><img src="${LOGO}" alt="Banoit"></button><span class="sp"></span><button class="ib" data-go="search" aria-label="Search">${icon("search")}</button><button class="ib" data-go="mylist" aria-label="My List">${icon("mark")}</button><button class="ib" data-act="profiles" aria-label="Profiles"><span class="av" style="background:${p.color}">${esc(p.name[0].toUpperCase())}</span></button>`;
}

/* ========== pages ========== */
let token = 0,
  heroT,
  heroI = 0,
  heroList = [];
const meta = (x) => `<div class="meta">${x.age ? `<span class="badge">${esc(x.age)}</span>` : ""}${x.length ? `<span>${x.length}</span>` : ""}${x.year ? `<span>${x.year}</span>` : ""}${x.vote ? `<span>★ ${x.vote}</span>` : ""}</div>`;
function heroHTML() {
  const x = heroList[heroI];
  return `<img class="bg" alt="" src="${IMG}w1280${x.backdrop}"><div class="hi">${titleArt(x, x.logo)}<div class="meta"><span class="badge t">TOP 10</span><b style="color:#fff">${x.type === "tv" ? "Series" : "Movie"} trending now</b></div>${meta(x)}<p class="ov">${esc(x.overview)}</p><div class="btns two"><button class="btn p" data-play="${x.type}/${x.id}">▶ <span>Watch Now</span></button><button class="btn" data-go="title/${x.type}/${x.id}">ⓘ Details</button></div></div><div class="dots">${heroList.map((_, i) => `<button data-dot="${i}" class="${i === heroI ? "on" : ""}" aria-label="Slide ${i + 1}"></button>`).join("")}</div>`;
}
function slide(i) {
  heroI = i;
  const h = $("#hero");
  if (!h) return;
  const old = [...h.querySelectorAll(".bg")].pop();
  h.innerHTML = heroHTML();
  if (old) {
    old.style.animation = "none";
    h.prepend(old);
    setTimeout(() => old.remove(), 900);
  }
}
function startHero() {
  clearInterval(heroT);
  heroT = setInterval(() => {
    if (!$("#player.on") && !$("#drawer.on") && !dlg.open) slide((heroI + 1) % heroList.length);
  }, 8000);
}

async function home(t) {
  const trending = await list("/trending/all/week");
  if (t !== token) return;
  heroList = trending.filter((x) => x.backdrop).slice(0, 6);
  heroI = 0;
  const p = me();
  const cont = Object.values(p.progress)
    .sort((a, b) => b.at - a.at)
    .map((v) =>
      card(v.item, {
        wide: true,
        extra: `<div class="bar"><i style="width:${(v.pos / v.dur) * 100}%"></i></div><p>${esc(v.item.title)}${v.label ? " · " + v.label : ""}</p>`,
      })
    )
    .join("");
  app.innerHTML =
    `<div class="hero" id="hero">${heroList.length ? heroHTML() : ""}</div>` +
    row("Welcome to Banoit", cards(trending.slice(6))) +
    row("Continue Watching", cont) +
    `<div id="rows"><div class="skel"></div></div>`;
  if (heroList.length) {
    startHero();
    heroList.forEach((x, i) =>
      logoPath(x)
        .then((l) => {
          x.logo = l;
          if (l && t === token && i === heroI) slide(i);
        })
        .catch(() => {})
    );
  }
  const jobs = [
    ["Top 10 Today", list("/trending/all/day"), "top"],
    ["Popular Series", list("/tv/popular", {}, "tv"), "", "hub/series"],
    ["Popular Movies", list("/movie/popular", {}, "movie"), "", "hub/movies"],
    p.seen[0] ? ["Because you viewed " + esc(p.seen[0].title), list(`/${p.seen[0].type}/${p.seen[0].id}/recommendations`, {}, p.seen[0].type)] : null,
    ["HUBS"],
    ["Anime", both(HUBS.anime.type, HUBS.anime.f), "", "hub/anime"],
    ["Recently Viewed", Promise.resolve(p.seen)],
    ["Now in Theaters", list("/movie/now_playing", {}, "movie")],
    ["Top Rated Series", list("/tv/top_rated", {}, "tv")],
    ["K-Drama", discover("tv", HUBS.kdrama.f), "", "hub/kdrama"],
    ["All Out Action", discover("movie", { genres: ["Action"] }), "", "genre/Action"],
    ["Laugh It Up", both(["movie", "tv"], { genres: ["Comedy"] }), "", "genre/Comedy"],
    ["Watch as a Family", both(["movie", "tv"], HUBS.family.f), "", "hub/family"],
    ["Award-Worthy Movies", list("/movie/top_rated", {}, "movie")],
  ].filter(Boolean);
  const results = await Promise.allSettled(jobs.map((j) => j[1]));
  if (t !== token) return;
  $("#rows").innerHTML =
    jobs
      .map(([title, , cls, more], i) => {
        if (title === "HUBS") return hubRow();
        const l = results[i].value;
        if (!l?.length) return "";
        if (cls === "top")
          return row(
            title,
            l
              .slice(0, 10)
              .map((x, n) => `<button class="card" data-go="title/${x.type}/${x.id}" aria-label="Number ${n + 1}: ${esc(x.title)}"><b>${n + 1}</b>${img(x.poster, "w342", x.title)}</button>`)
              .join(""),
            "top"
          );
        return row(title, cards(l), "", more);
      })
      .join("") + genreRow();
}

let tab = "",
  season = 1,
  current = null;
async function detail(t, type, id) {
  if (type !== "movie" && type !== "tv") {
    app.innerHTML = message("Title not found");
    return;
  }
  const same = current && current.key === type + ":" + id;
  const d = await tmdb(`/${type}/${id}`, {
    append_to_response: `videos,images,recommendations,similar,${type === "tv" ? "aggregate_credits,content_ratings" : "credits,release_dates"}`,
    include_image_language: "en,null",
  });
  if (t !== token) return;
  const x = item(d, type);
  x.logo = await logoPath(x, d.images || {});
  x.age =
    type === "tv"
      ? d.content_ratings?.results.find((r) => r.iso_3166_1 === "US")?.rating
      : d.release_dates?.results.find((r) => r.iso_3166_1 === "US")?.release_dates.find((r) => r.certification)?.certification;
  x.length = type === "tv" ? (d.number_of_seasons ? d.number_of_seasons + (d.number_of_seasons > 1 ? " Seasons" : " Season") : "") : hm(d.runtime);
  x.d = d;
  x.seasons = (d.seasons || []).filter((s) => s.season_number > 0 && s.episode_count);
  x.videos = (d.videos?.results || []).filter((v) => v.site === "YouTube").sort((a, b) => (b.type === "Trailer") - (a.type === "Trailer") || b.official - a.official);
  current = x;
  if (!same) {
    tab = "";
    const p = me().progress[x.key];
    season = p?.season || x.seasons[0]?.season_number || 1;
    seen(x);
  }
  if (t !== token) return;
  drawDetail(t);
}
function drawDetail(t) {
  const x = current,
    d = x.d,
    tv = x.type === "tv",
    p = me().progress[x.key],
    inList = me().list.some((y) => y.key === x.key),
    like = me().likes[x.key];
  const tabs = [...(tv && x.seasons.length ? ["Episodes"] : []), "You May Also Like", ...(d.belongs_to_collection ? ["Collection"] : []), "Cast", "Extras", "Details"];
  if (!tabs.includes(tab)) tab = tabs[0];
  const playText = p ? `▶ <span>Resume${p.label ? " " + p.label : ""}<i style="width:${Math.max(4, (p.pos / p.dur) * 100)}%"></i></span>` : `▶ <span>${tv ? "Watch S1 E1" : "Watch Now"}</span>`;
  app.innerHTML = `<div class="dhero">${x.backdrop ? `<img class="bg" alt="" src="${IMG}w1280${x.backdrop}">` : ""}<div class="hi" style="bottom:8px">${titleArt(x, x.logo, "h1")}${meta(x)}</div></div>
  <div class="pad"><div class="btns two"><button class="btn p" data-play="${x.type}/${x.id}">${playText}</button>${p ? `<button class="btn" data-act="restart">↺ Restart</button>` : ""}</div>
  <div class="acts"><button data-act="list" class="${inList ? "on" : ""}"><b>${inList ? "✓" : "+"}</b>My List</button><button data-act="like" class="${like ? "on" : ""}"><b>♥</b>${like ? "Liked" : "Rate"}</button><button data-act="trailer"><b>▷</b>Trailer</button><button data-act="link"><b>➰</b>My video</button></div>
  ${d.tagline ? `<p><b>${esc(d.tagline)}</b></p>` : ""}<p class="desc">${esc(x.overview || "No description yet.")}</p><div class="meta" style="margin-top:8px">${(d.genres || []).map((g) => (genreName(g.id) ? `<button data-go="genre/${genreName(g.id)}">${esc(g.name)}</button>` : `<span>${esc(g.name)}</span>`)).join("")}</div></div>
  <div class="tabs">${tabs.map((n) => `<button data-tab="${n}" class="${n === tab ? "on" : ""}">${n}</button>`).join("")}</div><div id="tabBody"></div>`;
  drawTab(t).catch(() => {
    const b = $("#tabBody");
    if (b && t === token) b.innerHTML = '<p class="note">Could not load this section.</p>';
  });
}
async function drawTab(t) {
  const x = current,
    d = x.d,
    body = $("#tabBody"),
    want = tab;
  const stale = () => t !== token || want !== tab || !body.isConnected;
  if (want === "Episodes") {
    const picked = season,
      s = await tmdb(`/tv/${x.id}/season/${picked}`);
    if (stale() || picked !== season) return;
    const p = me().progress[x.key];
    body.innerHTML = `<div class="pad" style="margin-bottom:14px"><select id="season" aria-label="Season">${x.seasons.map((n) => `<option value="${n.season_number}" ${n.season_number === season ? "selected" : ""}>${esc(n.name)}</option>`).join("")}</select></div><div class="eps">${(s.episodes || []).map((e) => `<button class="ep" data-play="tv/${x.id}" data-s="${picked}" data-e="${e.episode_number}">${img(e.still_path, "w300", e.name)}${p && p.season === picked && p.episode === e.episode_number ? `<div class="bar"><i style="width:${(p.pos / p.dur) * 100}%"></i></div>` : ""}<div><b>${e.episode_number}. ${esc(e.name)}</b></div><div class="meta">${e.runtime ? `<span>${hm(e.runtime)}</span>` : ""}<span>${esc((e.air_date || "").slice(0, 4))}</span></div><p>${esc(e.overview || "")}</p></button>`).join("")}</div>`;
  } else if (want === "You May Also Like") {
    const l = uniq([...items(d.recommendations || {}, x.type), ...items(d.similar || {}, x.type)]).slice(0, 24);
    body.innerHTML = l.length ? grid(l) : '<p class="note">Nothing to suggest yet.</p>';
  } else if (want === "Collection") {
    const c = await tmdb("/collection/" + d.belongs_to_collection.id);
    if (stale()) return;
    body.innerHTML = grid(items({ results: c.parts }, "movie").sort((a, b) => a.year - b.year));
  } else if (want === "Cast") {
    const cast = ((x.type === "tv" ? d.aggregate_credits : d.credits)?.cast || []).slice(0, 24);
    body.innerHTML = !cast.length
      ? '<p class="note">No cast listed yet.</p>'
      : `<div class="grid">${cast.map((c) => `<button class="card" data-go="person/${c.id}">${img(c.profile_path, "w342", c.name)}<p>${esc(c.name)}</p><span class="s">${esc(c.character || c.roles?.[0]?.character || "")}</span></button>`).join("")}</div>`;
  } else if (want === "Extras") {
    body.innerHTML = x.videos.length
      ? `<div class="eps">${x.videos.slice(0, 12).map((v) => `<button class="ep" data-yt="${esc(v.key)}"><img loading="lazy" alt="" src="https://i.ytimg.com/vi/${encodeURIComponent(v.key)}/mqdefault.jpg"><b>${esc(v.name)}</b><p>${esc(v.type)}</p></button>`).join("")}</div>`
      : '<p class="note">No videos yet.</p>';
  } else {
    const info = [
      ["Released", d.release_date || d.first_air_date],
      ["Status", d.status],
      ["Studios", (d.production_companies || []).map((c) => c.name).join(", ")],
      ["Language", (d.spoken_languages || []).map((l) => l.english_name).join(", ")],
      ["Created by", (d.created_by || []).map((c) => c.name).join(", ")],
      ["Director", (d.credits?.crew || []).filter((c) => c.job === "Director").map((c) => c.name).join(", ")],
    ];
    body.innerHTML = `<div class="pad">${info.filter((i) => i[1]).map(([k, v]) => `<p style="margin-bottom:8px"><b>${k}</b><br><span class="meta">${esc(v)}</span></p>`).join("")}</div>`;
  }
}

/* ========== brand channels ========== */
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const oldest = (a, b) => (a.date || "9999").localeCompare(b.date || "9999");
async function pages(path, params, type, max = 10) {
  const first = await tmdb(path, { ...params, page: 1 });
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, Math.min(first.total_pages || 1, max) - 1) }, (_, i) => tmdb(path, { ...params, page: i + 2 }).catch(() => ({ results: [] })))
  );
  return uniq([first, ...rest].flatMap((d) => items(d, type)));
}
const collection = (id) => tmdb("/collection/" + id).then((d) => items({ results: d.parts }, "movie").sort(oldest));
function brandSections(k, h) {
  const c = h.companies;
  const films = () =>
    pages("/discover/movie", { with_companies: c, without_genres: 99, "with_runtime.gte": 60, "primary_release_date.lte": day(0), sort_by: "primary_release_date.desc", include_adult: false }, "movie");
  const soon = () => list("/discover/movie", { with_companies: c, without_genres: 99, "primary_release_date.gte": day(1), sort_by: "primary_release_date.asc" }, "movie");
  const shows = () => pages("/discover/tv", { with_companies: c, without_genres: 99, sort_by: "popularity.desc" }, "tv", 3);
  if (k === "marvel") return [["The Avengers", collection(h.avengers), "row"], ["Coming Soon", soon(), "row"], ["All Marvel Movies", films(), "grid"], ["Marvel Series", shows(), "row"]];
  if (k === "dc") return [["Coming Soon", soon(), "row"], ["All DC Movies", films(), "grid"], ["DC Series", shows(), "row"]];
  return [
    ["Harry Potter Films", collection(1241), "grid"],
    ["Fantastic Beasts", collection(435259), "row"],
    ["Series", list("/search/tv", { query: "Harry Potter" }, "tv").then((l) => l.filter((x) => /harry potter/i.test(x.title) && !x.genres.some((g) => g === 99 || g === 10764))), "row"],
  ];
}
async function brandPage(t, k) {
  const h = HUBS[k];
  const head = `<div class="brandhead ${k} ${h.banners.length > 1 ? "two" : ""}">${h.banners.map((b, i) => `<img class="bg s${i}" alt="" src="${b}">`).join("")}<h1><img src="${h.head}" alt="${h.name}"></h1></div>`;
  app.innerHTML = head + '<div class="skel"></div>';
  if (h.network) {
    const load = (page) => tmdb("/discover/tv", { with_networks: h.network, sort_by: "popularity.desc", page });
    const first = await load(1);
    if (t !== token) return;
    const l = items(first, "tv"),
      have = new Set(l.map((x) => x.key));
    let page = 1,
      busy = false;
    app.innerHTML = head + `<h2 style="margin-top:20px">Cartoon Network Shows</h2>${grid(l)}${first.total_pages > 1 ? '<div class="btns" style="justify-content:center"><button class="btn" data-act="more">Load more</button></div>' : ""}`;
    more = async () => {
      if (busy) return;
      busy = true;
      try {
        const d = await load(page + 1);
        page++;
        const next = items(d, "tv").filter((x) => !have.has(x.key));
        next.forEach((x) => have.add(x.key));
        if (t === token) {
          $("#app .grid").insertAdjacentHTML("beforeend", cards(next));
          if (page >= d.total_pages) $('[data-act="more"]').remove();
        }
      } catch (e) {
        toast("Could not load more");
      }
      busy = false;
    };
    return;
  }
  const sec = brandSections(k, h),
    res = await Promise.allSettled(sec.map((x) => x[1]));
  if (t !== token) return;
  if (res.every((r) => r.status === "rejected")) throw res[0].reason;
  app.innerHTML =
    head +
    sec
      .map(([name, , kind], i) => {
        if (res[i].status === "rejected") return `<p class="note">${name} could not load.</p>`;
        const l = res[i].value;
        if (!l.length) return "";
        return kind === "row" ? row(name, cards(l)) : `<section><h2>${name} · ${l.length}</h2>${grid(l)}</section>`;
      })
      .join("");
}

let hubTab = "f";
async function hub(t, k) {
  if (HUBS[k]?.brand) return brandPage(t, k);
  const h = HUBS[k] || HUBS.movies,
    f = h.f || {};
  const [pop, top, recent] = await Promise.all([both(h.type, f), both(h.type, { ...f, sort: "score" }), both(h.type, { ...f, sort: "year" })]);
  if (t !== token) return;
  const star = pop.find((x) => x.backdrop);
  let body;
  if (hubTab === "a") body = grid(uniq([...pop, ...top]).sort((a, b) => a.title.localeCompare(b.title)));
  else
    body =
      row(h.name + " For You", cards(pop)) +
      row("Top Rated", cards(top)) +
      (star ? `<div class="feature"><img alt="" src="${IMG}w1280${star.backdrop}"><div><h3 class="tl" style="font-size:clamp(24px,6vw,48px)">${esc(star.title)}</h3><p>${esc(star.overview)}</p><div class="btns"><button class="btn p" data-go="title/${star.type}/${star.id}">▶ View</button></div></div></div>` : "") +
      row("New Releases", cards(recent));
  app.innerHTML = `<div class="brandhead">${star ? `<img class="bg" alt="" src="${IMG}w1280${star.backdrop}">` : ""}<h1 class="tl">${h.name}</h1></div><div class="chips"><button class="chip ${hubTab === "f" ? "on" : ""}" data-hubtab="f">Featured</button><button class="chip ${hubTab === "a" ? "on" : ""}" data-hubtab="a">A–Z</button></div>${body}${genreRow()}`;
}

/* infinite "load more" lists for genres */
let more = null;
async function genrePage(t, name) {
  if (!G[name]) {
    app.innerHTML = message("Genre not found");
    return;
  }
  const load = (page) => both(["movie", "tv"], { genres: [name], page });
  const first = await load(1);
  if (t !== token) return;
  app.innerHTML = `<div class="page"><h2>${name}</h2>${grid(first)}<div class="btns" style="justify-content:center"><button class="btn" data-act="more">Load more</button></div></div>`;
  let page = 1,
    busy = false;
  const have = new Set(first.map((x) => x.key));
  more = async () => {
    if (busy) return;
    busy = true;
    try {
      const l = (await load(++page)).filter((x) => !have.has(x.key));
      l.forEach((x) => have.add(x.key));
      if (t === token) $(".grid").insertAdjacentHTML("beforeend", cards(l));
    } catch (e) {
      page--;
      toast("Could not load more");
    }
    busy = false;
  };
}
async function person(t, id) {
  const d = await tmdb("/person/" + id, { append_to_response: "combined_credits" });
  if (t !== token) return;
  const l = uniq(items({ results: d.combined_credits?.cast || [] }).sort((a, b) => b.pop - a.pop)).slice(0, 60);
  app.innerHTML = `<div class="page"><div class="pad" style="display:flex;gap:16px;align-items:center;margin-bottom:20px">${d.profile_path ? `<img alt="" src="${IMG}w185${d.profile_path}" style="width:90px;border-radius:12px">` : ""}<div><h1>${esc(d.name)}</h1><p class="meta">${esc(d.known_for_department || "")}</p></div></div>${grid(l)}</div>`;
}
function myList() {
  const l = me().list;
  app.innerHTML = `<div class="page"><h2>My List</h2>${l.length ? grid(l) : '<div class="empty">Your list is empty. Tap + on any title to save it.</div>'}</div>`;
}

/* ========== smart search ========== */
const norm = (s) => String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function dist(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = [...Array(a.length + 1)].map((_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}
const SYN = {
  funny: "Comedy", comedy: "Comedy", comedies: "Comedy", scary: "Horror", horror: "Horror", animated: "Animation", animation: "Animation", cartoon: "Animation", cartoons: "Animation", scifi: "Sci-Fi", romantic: "Romance", romance: "Romance", kids: "Family", family: "Family", documentary: "Documentary", documentaries: "Documentary", action: "Action", thriller: "Thriller", crime: "Crime", drama: "Drama", dramas: "Drama", fantasy: "Fantasy", mystery: "Mystery", adventure: "Adventure", western: "Western", war: "War",
};
function parseQuery(q) {
  const f = { genres: [], words: [], tags: [] };
  let s = " " + norm(q.replace(/sci[\s-]?fi/gi, "scifi").replace(/k[\s-]drama/gi, "kdrama")) + " ",
    m;
  const take = (re, fn) => {
    if ((m = s.match(re))) {
      fn(m);
      s = s.replace(m[0], " ");
    }
  };
  take(/ (?:under|less than|below) (\d+) ?(h|hr|hrs|hour|hours|m|min|mins|minutes)? /, (m) => {
    f.max = /^h/.test(m[2] || "") || (!m[2] && +m[1] < 5) ? m[1] * 60 : +m[1];
    f.type = "movie";
    f.tags.push("under " + f.max + " min");
  });
  take(/ (19|20)(\d)0s /, (m) => {
    f.from = +(m[1] + m[2] + "0");
    f.to = f.from + 9;
    f.tags.push(f.from + "s");
  });
  take(/ (19\d\d|20\d\d) /, (m) => {
    f.from = f.to = +m[1];
    f.tags.push(m[1]);
  });
  take(/ (top rated|highest rated|best|top) /, () => {
    f.sort = "score";
    f.tags.push("top rated");
  });
  take(/ (newest|latest|new|recent) /, () => {
    f.sort = "year";
    f.tags.push("newest");
  });
  take(/ anime /, () => {
    f.genres.push("Animation");
    f.lang = "ja";
    f.tags.push("anime");
  });
  take(/ kdrama /, () => {
    f.genres.push("Drama");
    f.lang = "ko";
    f.type = "tv";
    f.tags.push("K-drama");
  });
  take(/ korean /, () => {
    f.lang = "ko";
    f.tags.push("Korean");
  });
  for (const w of s.trim().split(" ").filter(Boolean)) {
    if (/^(movie|movies|film|films)$/.test(w)) {
      f.type = "movie";
      f.tags.push("movies");
    } else if (/^(series|shows|tv)$/.test(w)) {
      f.type = "tv";
      f.tags.push("series");
    } else {
      let g = SYN[w];
      if (!g && w.length > 4) {
        const n = Object.keys(SYN).find((k) => k.length > 4 && dist(w, k) <= 1);
        if (n) g = SYN[n];
      }
      if (g) {
        f.genres.push(g);
        f.tags.push(g);
      } else f.words.push(w);
    }
  }
  return f;
}
function closeness(q, title) {
  const t = norm(title);
  if (t === q) return 100;
  if (t.startsWith(q)) return 80;
  if (t.includes(q)) return 60;
  const words = t.split(" ");
  let sum = 0;
  for (const w of q.split(" ")) {
    const lim = w.length > 6 ? 2 : w.length > 3 ? 1 : 0;
    const best = Math.min(...words.map((v) => (v.startsWith(w) ? 0 : dist(w, v))));
    if (best > lim) return 0;
    sum += best;
  }
  return 40 - sum * 5;
}
async function findTitles(q, S) {
  const f = parseQuery(q),
    out = { list: [], people: [], tags: f.tags, note: "" };
  const type = S.type || f.type,
    genres = [...new Set([...f.genres, ...(S.genre ? [S.genre] : [])])],
    sort = S.sort || f.sort;
  const fits = (x) => (!type || x.type === type) && (!S.genre || x.genres.some((i) => G[S.genre].includes(i)));
  const browse = () => both(type ? [type] : ["movie", "tv"], { ...f, genres, sort });
  const nq = norm(q);
  if (!nq) {
    out.list = genres.length || sort || type ? await browse() : await list("/trending/all/week");
    return out;
  }
  const multi = async (s, page = 1) => tmdb("/search/multi", { query: s, include_adult: false, page });
  if (!f.words.length && f.tags.length) {
    const [found, direct] = await Promise.all([browse(), multi(q)]);
    const exact = items(direct).filter((x) => norm(x.title) === nq && fits(x));
    out.list = uniq([...exact, ...found]);
    return out;
  }
  const raw = await multi(q);
  let hits = items(raw),
    people = (raw.results || []).filter((r) => r.media_type === "person");
  if (!hits.length && !people.length && f.tags.length) {
    const r = await multi(f.words.filter((w) => !/^(with|by|starring|featuring|me|some)$/.test(w)).join(" "));
    hits = items(r).filter((x) => (!f.from || (x.year >= f.from && x.year <= f.to)) && genres.every((g) => x.genres.some((i) => G[g].includes(i))));
    people = (r.results || []).filter((r) => r.media_type === "person");
  }
  if (!hits.length && !people.length) {
    const longest = nq.split(" ").sort((a, b) => b.length - a.length)[0];
    const stem = longest.slice(0, Math.max(3, Math.ceil(longest.length * 0.55)));
    const pgs = await Promise.all([multi(stem), multi(stem, 2), ...nq.split(" ").filter((w) => w.length > 3 && w !== stem).slice(0, 2).map((w) => multi(w))]);
    pgs.forEach((d) => items(d));
    hits = [...known.values()].map((x) => [x, closeness(nq, x.title)]).filter((a) => a[1] > 0).sort((a, b) => b[1] - a[1] || b[0].pop - a[0].pop).map((a) => a[0]);
    if (hits.length) out.note = `Showing close matches for “${q}”`;
  }
  out.people = people.slice(0, 8);
  if (!hits.length && people[0]) {
    hits = items({ results: people[0].known_for || [] });
    out.note = "Known for " + people[0].name;
  }
  out.list = uniq(hits).filter(fits);
  if (sort === "year") out.list.sort((a, b) => b.year - a.year);
  if (sort === "score") out.list.sort((a, b) => b.vote - a.vote);
  if (sort === "az") out.list.sort((a, b) => a.title.localeCompare(b.title));
  return out;
}
let S = { q: "", type: "", genre: "", sort: "" },
  searchNo = 0,
  typeT;
const freshS = (q) => ({ q: q || "", type: "", genre: "", sort: "" });
function searchPage() {
  const voice = window.SpeechRecognition || window.webkitSpeechRecognition;
  app.innerHTML = `<div class="page search"><div class="sbox">${icon("search")}<input id="q" type="text" inputmode="search" enterkeyhint="search" autocomplete="off" placeholder="Search movies, series, people" value="${esc(S.q)}" aria-label="Search"><button class="ib" data-act="clearSearch" id="qx" aria-label="Clear">✕</button>${voice ? `<button class="ib" data-act="voice" aria-label="Voice search">${icon("mic")}</button>` : ""}</div>
  <div class="seg" id="seg">${[["", "All"], ["movie", "Movies"], ["tv", "Series"]].map(([v, n]) => `<button class="${S.type === v ? "on" : ""}" data-type="${v}">${n}</button>`).join("")}</div>
  <div id="res" aria-live="polite"></div></div>`;
  results();
}
const ghost = () => `<div class="grid">${'<div class="ghost"></div>'.repeat(9)}</div>`;
async function results() {
  const el = $("#res");
  if (!el) return;
  const n = ++searchNo,
    q = S.q.trim();
  $("#seg").hidden = !q;
  $("#qx").hidden = !q;
  if (el.querySelector(".grid .card") && el.dataset.mode === (q ? "q" : "home")) el.classList.add("busy");
  else el.innerHTML = ghost();
  try {
    const r = await findTitles(q, q ? S : freshS());
    if (n !== searchNo || !el.isConnected) return;
    el.classList.remove("busy");
    el.dataset.mode = q ? "q" : "home";
    if (!q) {
      const rec = me().recent;
      el.innerHTML =
        (rec.length
          ? `<div class="shead"><h2>Recent</h2><button data-act="clearRecent">Clear</button></div><div class="recent">${rec.map((t) => `<button data-q="${esc(t)}">${icon("search")}<span>${esc(t)}</span></button>`).join("")}</div>`
          : "") +
        row("Categories", GENRES.map(tile).join("")) +
        `<h2>Trending now</h2>${grid(r.list)}`;
      return;
    }
    el.innerHTML =
      `<p class="note">${esc(r.note || r.list.length + (r.list.length === 1 ? " result" : " results"))}${r.tags.length ? " · " + r.tags.map((t) => `<span class="badge t">${esc(t)}</span>`).join(" ") : ""}</p>` +
      (r.people.length
        ? `<div class="row people-row">${r.people.map((p) => `<button data-go="person/${p.id}">${p.profile_path ? `<img alt="" src="${IMG}w185${p.profile_path}">` : `<i>${esc(p.name[0])}</i>`}<span>${esc(p.name)}</span></button>`).join("")}</div>`
        : "") +
      (r.list.length ? grid(r.list) : `<div class="empty"><p>No results for “${esc(q)}”.</p><p>Check the spelling or try fewer words.</p></div>`);
  } catch (e) {
    if (n === searchNo && el.isConnected) {
      el.classList.remove("busy");
      el.innerHTML = `<div class="empty">Search could not reach TMDB.<div class="btns" style="justify-content:center"><button class="btn" data-act="retrySearch">Try again</button></div></div>`;
    }
  }
}

/* ========== router ========== */
let route = "home",
  shown = "";
function go(r) {
  route = r;
  try {
    if (location.hash !== "#" + r) location.hash = r;
  } catch (e) {}
  render();
  scrollTo(0, 0);
}
async function render() {
  const t = ++token;
  clearInterval(heroT);
  setMenu(false);
  header();
  if (route !== shown) {
    shown = route;
    app.classList.remove("in");
    void app.offsetWidth;
    app.classList.add("in");
  }
  const [page, a, b] = route.split("/");
  let arg = a || "";
  try {
    arg = decodeURIComponent(arg);
  } catch (e) {}
  try {
    if (page === "search") {
      if (arg) S = freshS(arg);
      searchPage();
      return;
    }
    if (page === "mylist") {
      myList();
      return;
    }
    if (page === "categories") {
      categories();
      return;
    }
    if (!(page === "title" && current && current.key === a + ":" + b)) app.innerHTML = skeleton();
    if (page === "title") await detail(t, a, b);
    else if (page === "hub") await hub(t, arg);
    else if (page === "genre") await genrePage(t, arg);
    else if (page === "person") await person(t, arg);
    else await home(t);
  } catch (e) {
    if (t !== token) return;
    app.innerHTML = message(`<p><b>Couldn't load from TMDB.</b></p><p>${esc(e.message)}</p><p>Check your internet.</p>`, true);
  }
}
addEventListener("hashchange", () => {
  const r = location.hash.slice(1) || "home";
  if (r !== route) {
    route = r;
    closePlayer();
    render();
    scrollTo(0, 0);
  }
});

/* ========== player (Series Player UI + adaptive Bandit streams) ========== */
let P = null,
  currentPlayer = null,
  playNo = 0;
const audioPrefs = new Map(); // title key -> selected MovieBox audio version
const vkey = (x, s, e) => (x.type === "tv" ? `${x.key}:${s}:${e}` : x.key);

const P_ICON = {
  play: '<svg viewBox="0 0 24 24"><path class="f" d="M6 4l14 8-14 8z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path class="f" d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>',
  vol: '<svg viewBox="0 0 24 24"><path d="M3 9h4l5-4v14l-5-4H3zM16 8a5 5 0 0 1 0 8M19 5a9 9 0 0 1 0 14"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path d="M3 9h4l5-4v14l-5-4H3zM16 9l5 6M21 9l-5 6"/></svg>',
};
const POPS = ["pEps", "pTracks", "pSpeed", "pQuality"];
const epCache = new Map();
let hideT = null,
  pvToastT = null;

const pEl = (id) => document.querySelector(`#player #${id}`);

function pvToast(t) {
  const el = pEl("pToast");
  if (!el) return;
  el.textContent = t;
  el.classList.add("on");
  clearTimeout(pvToastT);
  pvToastT = setTimeout(() => el.classList.remove("on"), 950);
}

function fmtTime(t) {
  if (!isFinite(t) || t < 0) t = 0;
  t = Math.floor(t);
  const h = Math.floor(t / 3600),
    m = Math.floor((t % 3600) / 60),
    s = t % 60;
  return (h ? h + ":" + (m < 10 ? "0" : "") : "") + m + ":" + (s < 10 ? "0" : "") + s;
}

function shell(title, sub, inner, yt) {
  teardownEngines();
  const el = $("#player");
  el.classList.add("on");
  el.classList.toggle("yt", !!yt);
  el.innerHTML = `<div class="ptop"><button class="ib" data-act="close" aria-label="Close player">✕</button><div><b>${esc(title)}</b><div class="meta">${esc(sub || "")}</div></div><span class="sp"></span><span id="pctl" class="pctl"></span></div>${inner}`;
  return el;
}
function stateScreen(title, sub, inner) {
  teardownEngines();
  const el = $("#player");
  el.classList.add("on");
  el.classList.remove("yt");
  el.innerHTML = `<div class="ptop"><button class="ib" data-act="close" aria-label="Close player">✕</button><div><b>${esc(title)}</b><div class="meta">${esc(sub || "")}</div></div></div><div class="pstate">${inner}</div>`;
  return el;
}
function youtube(key, title, sub, note) {
  shell(
    title,
    sub,
    `<div style="height:66px"></div><iframe allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin" src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(key)}?autoplay=1&playsinline=1&rel=0"></iframe><div class="pc"><div><span class="meta">${esc(note || "")}</span><span class="sp"></span><a class="btn" target="_blank" rel="noopener" href="https://www.youtube.com/watch?v=${encodeURIComponent(key)}">Open in YouTube</a></div></div>`,
    true
  );
}

function watchUrl(subjectId, detailPath, se, ep, resolution) {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  const qs = new URLSearchParams({
    se: String(se),
    ep: String(ep),
    detail_path: detailPath || String(subjectId),
    resolution: String(resolution || 0),
  });
  if (STREAM_BASE && !local) {
    return `${STREAM_BASE}/api/watch?subject_id=${encodeURIComponent(subjectId)}&${qs.toString()}`;
  }
  return `${API_BASE}/watch/${encodeURIComponent(subjectId)}?${qs.toString()}`;
}

function dashUrl(subjectId, se, ep, res, file, src) {
  const r = parseInt(res, 10) || 0;
  const prefix = r > 0 ? `${r}p/` : "";
  let q = "";
  if (src && src.url) {
    const p = new URLSearchParams({ src: src.url });
    if (src.sign_cookie) p.set("c", src.sign_cookie);
    q = `?${p.toString()}`;
  }
  return `${API_BASE}/dash/${encodeURIComponent(subjectId)}/${se}/${ep}/${prefix}${encodeURIComponent(file)}${q}`;
}

const fileFromUrl = (url) => {
  try {
    const p = new URL(url, location.href).pathname;
    return p.split("/").filter(Boolean).pop() || "index.mpd";
  } catch (e) {
    return "index.mpd";
  }
};
const isH264 = (c) => /h264|avc/i.test(String(c || ""));
const isHevc = (c) => /hevc|hvc|h265/i.test(String(c || ""));
const canPlayHevc = () => {
  try {
    const ms = window.MediaSource || window.WebKitMediaSource;
    return !!(ms && ms.isTypeSupported && ms.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"'));
  } catch (e) {
    return false;
  }
};

async function play(type, id, s, e) {
  if (type !== "movie" && type !== "tv") return;
  try {
    if (!current || current.key !== type + ":" + id) {
      go(`title/${type}/${id}`);
      await waitFor(type + ":" + id);
    }
    const x = current,
      p = me().progress[x.key];
    s = s || p?.season || x.seasons[0]?.season_number || 1;
    e = e || p?.episode || 1;
    const label = x.type === "tv" ? `S${s} E${e}` : "";
    const start =
      p && p.season === (x.type === "tv" ? s : undefined) && p.episode === (x.type === "tv" ? e : undefined)
        ? p.pos
        : 0;
    const no = ++playNo;
    if (P && P.v) keep();
    teardownEngines();
    const manual = DB.videos[vkey(x, s, e)];
    if (manual) {
      playerOpen(x, s, e, label, start, manual, null);
      return;
    }
    P = { x, s, e, label, v: null, saved: 0, ui: false };
    currentPlayer = null;
    stateScreen(
      x.title,
      label || String(x.year || ""),
      `<div class="pwait"></div><b>Resolving stream…</b><p>Matching this title and loading available qualities.</p>`
    );
    const se = x.type === "tv" ? s : 0,
      ep = x.type === "tv" ? e : 0;
    const pparams = new URLSearchParams({
      type: x.type,
      id: String(x.id),
      se: String(se),
      ep: String(ep),
      title: x.title,
      year: x.year ? String(x.year) : "",
    });
    pparams.set("_", String(Date.now()));
    const played = await apiFetchEach(
      `/tmdb/play?${pparams.toString()}`,
      { cache: "no-store" },
      (j) => !!(j && j.available)
    );
    const resolved = played.data || {};
    if (no !== playNo) return;
    if (!played.ok || !resolved.available) {
      failPlay(x, s, e, label, resolved);
      return;
    }
    const originalId = String(resolved.subject_id || "");
    const pref = audioPrefs.get(x.key);
    const tryStream = async (sid) => {
      const q = new URLSearchParams({
        detail_path: originalId,
        se: String(se),
        ep: String(ep),
        _: String(Date.now()),
      });
      const got = await apiFetchEach(
        `/api/stream/${encodeURIComponent(sid || originalId)}?${q.toString()}`,
        { cache: "no-store" },
        (j) => !!(j && Array.isArray(j.sources) && j.sources.length)
      );
      return { ok: got.ok, data: got.data || {} };
    };
    let streamId = originalId;
    let data;
    let srOk = false;
    if (pref && pref.subject_id && String(pref.subject_id) !== originalId) {
      const attempt = await tryStream(pref.subject_id);
      if (no !== playNo) return;
      if (attempt.ok && (attempt.data.sources || []).length) {
        streamId = String(pref.subject_id);
        data = attempt.data;
        srOk = true;
      }
    }
    if (!srOk) {
      const attempt = await tryStream(originalId);
      if (no !== playNo) return;
      data = attempt.data;
      srOk = attempt.ok;
    }
    if (!srOk || !(data.sources || []).length) {
      failPlay(x, s, e, label, { reason: data.error || "no_stream" });
      return;
    }
    // Some MovieBox uploads only expose a 15-minute preview under the
    // original subject while another audio version carries the full movie.
    // Prefer a full-length sibling version automatically.
    if (data.preview) {
      // A proxy hiccup can hand back only the preview row while the full
      // source exists; give the same version one fresh look before switching.
      await new Promise((r) => setTimeout(r, 400));
      const retry = await tryStream(streamId);
      if (no !== playNo) return;
      if (retry.ok && (retry.data.sources || []).length && !retry.data.preview) {
        data = retry.data;
      }
    }
    if (data.preview) {
      const tracksNow = audioTracksFromContext({ resolved, data });
      for (const cand of tracksNow.slice(0, 8)) {
        const candId = String(cand.subject_id || "");
        if (!candId || candId === streamId) continue;
        const alt = await tryStream(candId);
        if (no !== playNo) return;
        if (alt.ok && (alt.data.sources || []).length && !alt.data.preview) {
          streamId = candId;
          data = alt.data;
          srOk = true;
          audioPrefs.set(x.key, { subject_id: candId, language: cand.language || "" });
          break;
        }
      }
    }
    const sources = (data.sources || []).filter((src) => src && src.url);
    if (!sources.length) {
      failPlay(x, s, e, label, { reason: "no_stream" });
      return;
    }
    const previewOnly = !!data.preview;
    const resolvedNow = {
      ...resolved,
      subject_id: streamId,
      detail_path: originalId,
      original_subject_id: originalId,
    };
    playerOpen(x, s, e, label, start, null, { resolved: resolvedNow, data, sources });
    if (previewOnly) setTimeout(() => P && P.x === x && pvToast("Preview only — full movie isn't in this source"), 900);
  } catch (err) {
    if (P && P.x) failPlay(P.x, P.s, P.e, P.label, { reason: err.message || String(err) });
    else toast("Could not start playback");
  }
}

function failPlay(x, s, e, label, info) {
  const reasons = {
    not_on_moviebox: "Not found in the source library.",
    subject_not_found: "The source library has no stream for this title.",
    dash_only: "Only an adaptive stream is available for this title.",
    hevc_unsupported:
      "This title is encoded in H.265/HEVC. This browser can't decode H.265 natively and the built-in HEVC transcoder is unavailable here.",
    tmdb_key_missing: "TMDB key is not configured on the server.",
    no_stream: "No playable stream was returned.",
    stream_error: "The stream could not be loaded. Try another quality or title.",
  };
  const msg =
    info?.message ||
    reasons[info?.reason] ||
    (info?.reason && String(info.reason).length < 160 ? info.reason : "Could not start playback.");
  const cands = (info?.candidates || []).map((c) => c.name).filter(Boolean).slice(0, 4);
  teardownEngines();
  P = null;
  currentPlayer = null;
  const v = x.videos?.[0];
  stateScreen(
    x.title,
    label || String(x.year || ""),
    `<b>Playback unavailable</b><p>${esc(msg)}</p>${cands.length ? `<p class="meta">Closest matches: ${esc(cands.join(", "))}</p>` : ""}<div class="btns">${v ? `<button class="btn p" data-act="trailer">▶ Trailer</button>` : ""}<button class="btn" data-go="title/${x.type}/${x.id}">‹ Back to details</button></div>`
  );
}

function teardownEngines() {
  if (!P) return;
  try {
    if (P.dash) P.dash.destroy();
  } catch (e) {}
  try {
    if (P.hls) P.hls.destroy();
  } catch (e) {}
  try {
    if (P.hevcCleanup) P.hevcCleanup();
  } catch (e) {}
  P.dash = null;
  P.hls = null;
  P.hevcCleanup = null;
}

function playerMarkup() {
  return `<video id="pV" crossorigin="anonymous" playsinline webkit-playsinline x5-playsinline preload="metadata"></video>
<div class="ui" id="pUi">
  <div class="top">
    <button class="ib" id="pBack" title="Back" aria-label="Back"><svg viewBox="0 0 24 24"><path d="M20 12H4M10 6l-6 6 6 6"/></svg></button>
    <button class="ib" id="pRep" title="Report a problem" aria-label="Report a problem"><svg viewBox="0 0 24 24"><path d="M5 21V3M5 4h12l-3 4 3 4H5"/></svg></button>
  </div>
  <div class="p-toast" id="pToast"></div>
  <div class="pop" id="pNext"><h3>Next Episode</h3><div class="in" id="pNextIn"><div class="th" id="pNextTh"><svg width="28" height="28" viewBox="0 0 24 24"><path fill="#fff" d="M7 4l13 8-13 8z"/></svg></div><div id="pNextTxt"></div></div></div>
  <div class="ov" id="pEps">
    <div class="rate"><b id="pRateAge">13+</b><span id="pRateTxt"></span></div>
    <button class="x" id="pEpsX" title="Close" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M4 4l16 16M20 4L4 20"/></svg></button>
    <div class="dock">
      <div class="t2s"><button class="t2 on" id="pTEps">Episodes</button><button class="t2" id="pLike">You May Also Like</button><select class="spick" id="pSeasonSel" aria-label="Season"></select></div>
      <div class="rw">
        <button class="arr l off" id="pAL" title="Previous" aria-label="Previous"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>
        <div class="cards" id="pEpsList"></div>
        <button class="arr r" id="pAR" title="Next" aria-label="Next"><svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg></button>
      </div>
    </div>
  </div>
  <div class="pop" id="pTracks">
    <div><h3>Audio</h3><div id="pAudioList"></div></div>
    <div><h3>Subtitles</h3><div id="pSubList"></div></div>
  </div>
  <div class="pop" id="pQuality"><h3>Quality</h3><div id="pQList"></div></div>
  <div class="pop" id="pSpeed"><div class="v" id="pSpeedV">1.0x</div><input id="pSpeedR" type="range" min="0.5" max="2" step="0.25" value="1" aria-label="Playback speed"></div>
  <div class="bot">
    <div class="seek"><div class="bar" id="pBar"><div class="fill" id="pFill"></div></div><div class="time" id="pTime">0:00</div></div>
    <div class="row">
      <button class="ib" id="pPlay" title="Play/Pause" aria-label="Play or pause"></button>
      <button class="ib" id="pRw" title="Back 10s" aria-label="Back 10 seconds"><svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 0 3-6.2M4 4v5h5"/><text x="12" y="16" fill="#fff" stroke="none" font-size="8" text-anchor="middle" font-weight="700">10</text></svg></button>
      <button class="ib" id="pFw" title="Forward 10s" aria-label="Forward 10 seconds"><svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-3-6.2M20 4v5h-5"/><text x="12" y="16" fill="#fff" stroke="none" font-size="8" text-anchor="middle" font-weight="700">10</text></svg></button>
      <div class="vol"><button class="ib" id="pMute" title="Mute" aria-label="Mute"></button><input id="pVolR" type="range" min="0" max="1" step="0.05" value="1" aria-label="Volume"></div>
      <div class="title" id="pTitle"></div>
      <span class="nw" id="pNw"><button class="ib" id="pNextBtn" title="Next episode" aria-label="Next episode"><svg viewBox="0 0 24 24"><path d="M6 4l12 8-12 8zM20 4v16"/></svg></button><div class="nh"><div class="nhc" id="pNhc"></div></div></span>
      <button class="ib" id="pEpsBtn" title="Episodes" aria-label="Episodes"><svg viewBox="0 0 24 24"><rect x="3" y="9" width="14" height="10" rx="1"/><path d="M7 6h14v10M10 3h11"/></svg></button>
      <button class="ib" id="pTrkBtn" title="Audio &amp; subtitles" aria-label="Audio and subtitles"><svg viewBox="0 0 24 24"><path d="M3 4h18v13H10l-4 3v-3H3zM7 9h10M7 13h6"/></svg></button>
      <button class="ib" id="pSpdBtn" title="Speed" aria-label="Speed"><svg viewBox="0 0 24 24"><path d="M3.5 18a9 9 0 1 1 17 0"/><path d="M12 14l4-5"/><circle cx="12" cy="15" r="1.6" class="f"/></svg></button>
      <button class="ib" id="pQBtn" title="Quality" aria-label="Quality"><span class="qbadge" id="pQBadge">HD</span></button>
      <button class="ib" id="pFsBtn" title="Fullscreen" aria-label="Fullscreen"><svg viewBox="0 0 24 24"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg></button>
    </div>
  </div>
</div>`;
}

function anyPop() {
  return POPS.some((id) => pEl(id)?.classList.contains("on"));
}
function closePops() {
  POPS.forEach((id) => pEl(id)?.classList.remove("on"));
}
function togglePop(id) {
  const el = pEl(id);
  if (!el) return;
  const was = el.classList.contains("on");
  closePops();
  if (!was) {
    el.classList.add("on");
    pEl("pNext")?.classList.remove("on");
  }
}
function wake() {
  const ui = pEl("pUi");
  if (!ui || !P) return;
  ui.classList.remove("hide");
  clearTimeout(hideT);
  hideT = setTimeout(() => {
    if (!P || !P.v || P.v.paused || anyPop() || pEl("pEps")?.classList.contains("on") || pEl("pSpeed")?.classList.contains("on")) return;
    pEl("pUi")?.classList.add("hide");
  }, 3000);
}

function audioTracksFromContext(ctx) {
  const data = ctx?.data || {};
  const cur = String(ctx?.resolved?.subject_id || "");
  const out = [];
  const seen = new Set();
  const add = (t) => {
    if (!t) return;
    const id = String(t.subject_id || t.subjectId || "");
    if (!id) return;
    const name = String(t.language || t.lanName || t.code || t.lanCode || "Audio").trim();
    if (!t.original && /\bsub(?:s|titles?|bed)?\b/i.test(name) && !/\bdub\b/i.test(name)) return;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({
      subject_id: id,
      language: name,
      code: t.code || t.lanCode || null,
      original: !!t.original,
    });
  };
  for (const d of ctx?.resolved?.dubs || []) add(d);
  for (const t of Array.isArray(data.audio_tracks) ? data.audio_tracks : []) add(t);
  const orig = String(ctx?.resolved?.original_subject_id || ctx?.resolved?.detail_path || "");
  if (orig && !out.some((t) => t.subject_id === orig)) {
    out.unshift({ subject_id: orig, language: "Original Audio", code: null, original: true });
  }
  if (cur && !out.some((t) => t.subject_id === cur)) {
    out.push({ subject_id: cur, language: "Current audio", code: null, original: false });
  }
  return out;
}

function playerOpen(x, s, e, label, start, manualSrc, ctx, opts) {
  if (P && P.v) keep();
  teardownEngines();
  const el = $("#player");
  el.classList.add("on");
  el.classList.remove("yt");
  el.innerHTML = playerMarkup();

  const v = pEl("pV");
  if (manualSrc) v.removeAttribute("crossorigin");
  const sub = label || (x.type === "movie" ? String(x.year || "") : "");
  P = {
    x,
    s,
    e,
    label,
    v,
    ui: true,
    start: start || 0,
    seeked: false,
    saved: 0,
    manualSrc: manualSrc || null,
    ctx: ctx || null,
    engine: "none",
    source: null,
    quality: "auto",
    subCode: "off",
    levels: [],
    dash: null,
    hls: null,
    hevcCleanup: null,
    hlsSources: [],
    dashSources: [],
    mp4Sources: [],
    episodes: [],
    episodeSeason: s,
    episodeTab: "eps",
    started: false,
    loadToken: 0,
    audioId: String(ctx?.resolved?.subject_id || ""),
    audioTracks: audioTracksFromContext(ctx),
    audioSwitching: null,
    resumePaused: !!(opts && opts.paused),
  };
  currentPlayer = P;

  const tv = x.type === "tv";
  pEl("pNw").style.display = tv ? "" : "none";
  pEl("pEpsBtn").style.display = tv ? "" : "none";
  pEl("pTitle").textContent = tv ? `${x.title} · S${s} E${e}` : x.title;
  pEl("pRateAge").textContent = x.age || "13+";
  pEl("pRateTxt").textContent = x.age ? "Viewer discretion advised" : "Viewer discretion advised";
  pEl("pPlay").innerHTML = P_ICON.play;
  pEl("pMute").innerHTML = P_ICON.vol;

  if (opts) {
    if (opts.volume != null) v.volume = Math.max(0, Math.min(1, +opts.volume || 0));
    if (opts.muted != null) v.muted = !!opts.muted;
    if (opts.speed) {
      const sp = Math.max(0.5, Math.min(2, +opts.speed || 1));
      pEl("pSpeedR").value = String(sp);
      pEl("pSpeedV").textContent = sp.toFixed(2).replace(/0$/, "") + "x";
    }
    pEl("pVolR").value = v.muted ? 0 : v.volume;
    pEl("pMute").innerHTML = v.muted || v.volume === 0 ? P_ICON.mute : P_ICON.vol;
  }

  const data = ctx?.data || {};
  const srcs = (ctx?.sources || []).filter((src) => src && src.url);
  P.hlsSources = srcs.filter((src) => src.kind === "hls");
  P.dashSources = srcs.filter((src) => src.kind === "dash");
  P.mp4Sources = srcs.filter((src) => src.kind !== "hls" && src.kind !== "dash");
  if (opts?.quality && opts.quality !== "auto") {
    const want = parseInt(opts.quality, 10) || 0;
    const heights = [...new Set(srcs.map((src) => parseInt(src.resolution, 10)).filter(Boolean))];
    if (want) {
      if (heights.includes(want)) P.quality = String(want);
      else {
        const lower = heights.filter((h) => h <= want).sort((a, b) => b - a)[0];
        P.quality = lower ? String(lower) : "auto";
      }
    }
  }

  /* ---------- subtitles (external tracks) ---------- */
  const wantSub = opts?.subtitle || null;
  let restoreTr = null;
  for (const subRow of data.subtitles || []) {
    if (!subRow || !subRow.url) continue;
    const tr = document.createElement("track");
    tr.kind = "subtitles";
    tr.label = subRow.language || subRow.code || "Subtitle";
    tr.srclang = subRow.code || "en";
    tr.dataset.code = subRow.code || subRow.language || "sub";
    tr.src = `${API_BASE}/api/subtitle?u=${encodeURIComponent(subRow.url)}`;
    v.appendChild(tr);
    if (
      wantSub &&
      !restoreTr &&
      ((wantSub.label && tr.label === wantSub.label) || (wantSub.code && tr.srclang === wantSub.code))
    ) {
      restoreTr = tr;
    }
  }
  if (restoreTr) {
    const wantLabel = restoreTr.label,
      wantCode = restoreTr.srclang;
    try {
      restoreTr.default = true;
    } catch (e) {}
    const applySub = () => {
      if (!P || P.v !== v) return;
      const tt = [...(v.textTracks || [])].filter((t) => t.kind === "subtitles" || t.kind === "captions");
      const hit =
        tt.find((t) => t.label === wantLabel) || (wantCode && tt.find((t) => t.language === wantCode));
      if (hit) tt.forEach((t) => (t.mode = t === hit ? "showing" : "disabled"));
    };
    applySub();
    setTimeout(applySub, 250);
  }

  /* ---------- wire controls ---------- */
  const toggle = () => {
    if (!P || !P.v) return;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  };
  const skip = (n) => {
    if (!P || !P.v) return;
    v.currentTime = Math.min(v.duration || 1e9, Math.max(0, (v.currentTime || 0) + n));
    pvToast((n > 0 ? "+" : "") + n + "s");
  };
  pEl("pPlay").onclick = toggle;
  pEl("pRw").onclick = () => skip(-10);
  pEl("pFw").onclick = () => skip(10);
  pEl("pBack").onclick = () => {
    closePlayer();
    render();
  };
  pEl("pRep").onclick = () => pvToast("Try another quality if playback stalls");
  v.onclick = () => {
    if (anyPop()) closePops();
    else toggle();
    wake();
  };
  v.ondblclick = () => toggleFs();
  const toggleFs = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
  };
  pEl("pFsBtn").onclick = toggleFs;
  pEl("pBar").onclick = (ev) => {
    const r = pEl("pBar").getBoundingClientRect();
    if (v.duration && isFinite(v.duration)) {
      v.currentTime = ((ev.clientX - r.left) / r.width) * v.duration;
      wake();
    }
  };
  pEl("pVolR").oninput = () => {
    v.volume = +pEl("pVolR").value;
    v.muted = false;
    syncVol();
  };
  pEl("pMute").onclick = () => {
    v.muted = !v.muted;
    syncVol();
  };
  const syncVol = () => {
    if (!P || P.v !== v) return;
    pEl("pVolR").value = v.muted ? 0 : v.volume;
    pEl("pMute").innerHTML = v.muted || v.volume === 0 ? P_ICON.mute : P_ICON.vol;
  };
  v.onvolumechange = syncVol;
  v.onplay = () => {
    if (!P || P.v !== v) return;
    pEl("pPlay").innerHTML = P_ICON.pause;
    wake();
  };
  v.onpause = () => {
    if (!P || P.v !== v) return;
    pEl("pPlay").innerHTML = P_ICON.play;
    pEl("pUi")?.classList.remove("hide");
    keep();
  };

  /* ---------- progress / time / next ---------- */
  const maybeSeek = () => {
    if (!P || P.v !== v || P.seeked) return;
    if (P.start > 1 && isFinite(v.duration) && v.duration > P.start + 5) {
      try {
        v.currentTime = P.start;
        P.seeked = true;
      } catch (e) {}
    }
  };
  v.onloadedmetadata = () => {
    if (!P || P.v !== v) return;
    maybeSeek();
    updateQualityBadge();
  };
  v.ondurationchange = maybeSeek;
  v.ontimeupdate = () => {
    if (!P || P.v !== v) return;
    const d = v.duration || 0;
    pEl("pFill").style.width = (d && isFinite(d) ? (v.currentTime / d) * 100 : 0) + "%";
    pEl("pTime").textContent = fmtTime(d && isFinite(d) ? d - v.currentTime : 0);
    if (Date.now() - P.saved > 3000) {
      P.saved = Date.now();
      keep();
    }
    if (P.x.type === "tv" && d && isFinite(d) && d - v.currentTime < 30) showNext();
    else if (!pEl("pEps")?.classList.contains("on")) hideNext();
    updateQualityBadge();
  };
  v.onended = () => {
    if (!P || P.v !== v) return;
    const nx = nextEpInfo();
    if (nx) playEpisode(nx.season, nx.ep);
    else keep();
  };
  v.addEventListener("error", () => {
    if (!P || P.v !== v) return;
    if (P.manualSrc) return engineFail(P, "That video link could not be played.");
    engineFail(P, hevcCopy(P.source));
  });
  v.addEventListener("playing", () => {
    if (!P || P.v !== v) return;
    P.started = true;
    // Audio-only symptom: HEVC source opened but no video plane decoded.
    const srcCodec = P.source?.codec || "";
    if (isHevc(srcCodec) || /\.mp4|\/watch\//.test(v.currentSrc || "")) {
      setTimeout(() => {
        if (!P || P.v !== v || v.paused) return;
        if ((v.videoWidth || 0) === 0 && isHevc(srcCodec)) engineFail(P, hevcCopy(P.source));
      }, 12000);
    }
  });
  v.addEventListener("loadeddata", () => {
    if (!P || P.v !== v) return;
    maybeSeek();
  });

  /* ---------- popups / overlays ---------- */
  pEl("pEpsX").onclick = closePops;
  pEl("pEpsBtn").onclick = () => {
    P.episodeTab = "eps";
    renderEps();
    togglePop("pEps");
  };
  pEl("pTEps").onclick = () => {
    P.episodeTab = "eps";
    renderEps();
  };
  pEl("pLike").onclick = () => {
    P.episodeTab = "like";
    renderEps();
  };
  pEl("pSeasonSel").onchange = () => {
    P.episodeSeason = +pEl("pSeasonSel").value || P.s;
    loadEpisodes(P.episodeSeason).then(() => {
      if (P) renderEps();
    });
  };

  pEl("pNextIn").onclick = () => {
    const nx = nextEpInfo();
    if (nx) playEpisode(nx.season, nx.ep);
  };
  pEl("pNextBtn").onclick = () => {
    const nx = nextEpInfo();
    if (nx) playEpisode(nx.season, nx.ep);
    else pvToast("Last episode");
  };
  pEl("pNw").addEventListener("mouseenter", fillNH);
  pEl("pNw").addEventListener("focusin", fillNH);

  pEl("pTrkBtn").onclick = () => {
    buildTracks();
    togglePop("pTracks");
  };
  pEl("pSpdBtn").onclick = () => togglePop("pSpeed");
  pEl("pSpeedR").oninput = () => {
    v.playbackRate = +pEl("pSpeedR").value;
    pEl("pSpeedV").textContent = (+pEl("pSpeedR").value).toFixed(2).replace(/0$/, "") + "x";
  };
  pEl("pQBtn").onclick = () => {
    renderQualityMenu();
    togglePop("pQuality");
  };

  /* ---------- episode cards carousel ---------- */
  const cardsEl = pEl("pEpsList");
  const updArr = () => {
    if (!P) return;
    pEl("pAL")?.classList.toggle("off", cardsEl.scrollLeft < 4);
    pEl("pAR")?.classList.toggle(
      "off",
      cardsEl.scrollLeft + cardsEl.clientWidth >= cardsEl.scrollWidth - 4
    );
  };
  pEl("pAL").onclick = () => cardsEl.scrollBy({ left: -cardsEl.clientWidth * 0.8, behavior: "smooth" });
  pEl("pAR").onclick = () => cardsEl.scrollBy({ left: cardsEl.clientWidth * 0.8, behavior: "smooth" });
  cardsEl.addEventListener("scroll", updArr);
  cardsEl.addEventListener(
    "wheel",
    (ev) => {
      if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
        ev.preventDefault();
        cardsEl.scrollBy({ left: ev.deltaY * 2 });
      }
    },
    { passive: false }
  );
  const jumpCards = () => {
    cardsEl.style.scrollBehavior = "auto";
    cardsEl.scrollLeft = 0;
    cardsEl.style.scrollBehavior = "";
    setTimeout(updArr, 60);
    setTimeout(updArr, 600);
  };
  if (window.MutationObserver) new MutationObserver(jumpCards).observe(cardsEl, { childList: true });

  el.onmousemove = wake;
  el.ontouchstart = wake;

  /* ---------- engine selection ---------- */
  if (manualSrc) {
    const low = manualSrc.split("?")[0].toLowerCase();
    if (low.endsWith(".mpd") && window.dashjs) {
      P.engine = "dash";
      initDash(P, manualSrc);
    } else if (low.endsWith(".m3u8") && window.Hls && window.Hls.isSupported()) {
      P.engine = "hls";
      initHls(P, manualSrc);
    } else {
      P.engine = "src";
      P.source = { kind: "mp4", url: manualSrc, resolution: "Auto", codec: "" };
      initSrc(P);
    }
  } else {
    const hlsGood = P.hlsSources.filter((src) => isH264(src.codec) || !src.codec);
    if (hlsGood.length) {
      P.engine = "hls";
      P.levels = [...new Set(hlsGood.map((src) => parseInt(src.resolution, 10) || 0).filter(Boolean))]
        .sort((a, b) => b - a)
        .map((h, i) => ({ index: i, height: h, bitrate: 0, provisional: true }));
      const se = x.type === "tv" ? s : 0,
        ep = x.type === "tv" ? e : 0;
      initHls(
        P,
        ABSUrl("dash") + `/${encodeURIComponent(ctx.resolved.subject_id)}/${se}/${ep}/master.m3u8`
      );
    } else if (P.dashSources.length) {
      P.engine = "dash";
      const se = x.type === "tv" ? s : 0,
        ep = x.type === "tv" ? e : 0;
      const dash = [...P.dashSources].sort(
        (a, b) => (parseInt(b.resolution, 10) || 0) - (parseInt(a.resolution, 10) || 0)
      )[0];
      P.source = dash;
      setProvisionalDash(P);
      initDash(
        P,
        dashUrl(
          ctx.resolved.subject_id,
          se,
          ep,
          parseInt(dash.resolution, 10) || 0,
          fileFromUrl(dash.url),
          dash
        )
      );
    } else if (P.mp4Sources.length) {
      const mp4 = [...P.mp4Sources].sort(
        (a, b) =>
          (parseInt(b.resolution, 10) || 0) - (parseInt(a.resolution, 10) || 0) ||
          (isH264(a.codec) ? -1 : 1) - (isH264(b.codec) ? -1 : 1)
      )[0];
      P.engine = "src";
      P.source = mp4;
      P.levels = [...new Set(P.mp4Sources.map((src) => parseInt(src.resolution, 10) || 0).filter(Boolean))]
        .sort((a, b) => b - a)
        .map((h) => ({ index: 0, height: h, bitrate: 0 }));
      initSrc(P);
    } else if (P.hlsSources.length) {
      P.engine = "hls";
      const se = x.type === "tv" ? s : 0,
        ep = x.type === "tv" ? e : 0;
      initHls(
        P,
        ABSUrl("dash") + `/${encodeURIComponent(ctx.resolved.subject_id)}/${se}/${ep}/master.m3u8`
      );
    } else {
      engineFail(P, "No playable stream was returned for this title.");
    }
  }

  renderQualityMenu();
  if (tv) {
    loadEpisodes(s).then((list) => {
      if (!P || P.x !== x || P.episodeSeason !== s) return;
      P.episodes = list;
      if (pEl("pEps")?.classList.contains("on") && P.episodeTab === "eps") renderEps();
      fillNextPopup();
    });
    loadEpisodesForSeasons(x);
  }
  wake();
}

function ABSUrl(kind) {
  return kind === "dash" ? `${API_BASE}/dash` : `${API_BASE}/${kind}`;
}

function setProvisionalDash(P) {
  const res = [];
  for (const s of P.dashSources || []) {
    const n = parseInt(s.resolution, 10) || 0;
    if (n && !res.includes(n)) res.push(n);
  }
  P.levels = res.sort((a, b) => b - a).map((h, i) => ({ index: i, height: h, bitrate: 0, provisional: true }));
}

/* ========== engines ========== */
function initSrc(P) {
  const v = P.v;
  const src = P.source || {};
  const x = P.x;
  const se = x.type === "tv" ? P.s : 0,
    ep = x.type === "tv" ? P.e : 0;
  if (!P.manualSrc && P.ctx && src.kind === "mp4" && src.resolution !== "Auto") {
    v.src = watchUrl(
      P.ctx.resolved.subject_id,
      P.ctx.resolved.detail_path,
      se,
      ep,
      parseInt(src.resolution, 10) || 0
    );
  } else if (!P.manualSrc && P.ctx && src.kind === "mp4") {
    v.src = watchUrl(P.ctx.resolved.subject_id, P.ctx.resolved.detail_path, se, ep, 0);
  } else {
    v.src = src.url;
  }
  v.playbackRate = +pEl("pSpeedR").value || 1;
  if (!P.resumePaused) v.play().catch(() => {});
}

function ensureScript(src, check) {
  return new Promise((resolve) => {
    try {
      if (check()) return resolve(true);
    } catch (e) {}
    const s = document.createElement("script");
    s.src = src + (src.includes("?") ? "&" : "?") + "v=" + Date.now();
    s.async = true;
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(!!ok && (() => { try { return !!check(); } catch (e) { return false; } })());
    };
    s.onload = () => finish(true);
    s.onerror = () => finish(false);
    document.head.appendChild(s);
    setTimeout(() => finish(true), 8000);
  });
}

async function initHls(P, url) {
  const v = P.v;
  let Hls = window.Hls;
  const nativeHls = !!v.canPlayType("application/vnd.apple.mpegurl");
  if (!(Hls && Hls.isSupported()) && !nativeHls) {
    await ensureScript("vendor/hls.min.js", () => !!(window.Hls && window.Hls.isSupported()));
    if (!P || currentPlayer !== P || P.v !== v) return;
    Hls = window.Hls;
  }
  if (Hls && Hls.isSupported()) {
    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: 60,
      maxBufferLength: 30,
      maxMaxBufferLength: 120,
      startLevel: -1,
      manifestLoadingMaxRetry: 3,
      manifestLoadingRetryDelay: 500,
      fragLoadingMaxRetry: 4,
      fragLoadingRetryDelay: 500,
      levelLoadingMaxRetry: 3,
      capLevelToPlayerSize: false,
    });
    P.hls = hls;
    let recovered = 0;
    hls.on(Hls.Events.MEDIA_ATTACHED, () => {
      if (P.hls !== hls) return;
      hls.loadSource(url);
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (!P || P.hls !== hls) return;
      P.levels = (hls.levels || []).map((l, i) => ({
        index: i,
        height: l.height || Math.round(((l.width || 0) * 9) / 16) || 0,
        bitrate: l.bitrate || 0,
      }));
      P.levels.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
      renderQualityMenu();
      if (P.quality !== "auto") applyQuality(P.quality, true);
      v.playbackRate = +pEl("pSpeedR").value || 1;
      if (!P.resumePaused) v.play().catch(() => {});
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, () => updateQualityBadge());
    hls.on(Hls.Events.ERROR, (_, d) => {
      if (!P || P.hls !== hls) return;
      if (!d.fatal) return;
      if (d.type === Hls.ErrorTypes.NETWORK_ERROR && recovered < 2) {
        recovered++;
        try {
          hls.startLoad();
          return;
        } catch (e) {}
      }
      if (d.type === Hls.ErrorTypes.MEDIA_ERROR && recovered < 2) {
        recovered++;
        try {
          hls.recoverMediaError();
          return;
        } catch (e) {}
      }
      engineFail(P, "The HLS stream could not be loaded. Try another quality.");
    });
    hls.attachMedia(v);
    return;
  }
  // Native HLS (Safari / iOS)
  if (nativeHls) {
    v.src = url;
    v.playbackRate = +pEl("pSpeedR").value || 1;
    if (!P.resumePaused) v.play().catch(() => {});
    return;
  }
  engineFail(P, "The HLS player could not be loaded. Try another quality.");
}

async function initDash(P, url) {
  const v = P.v;
  const codec = String(P.source?.codec || "");
  const hevcLikely = isHevc(codec) || (!codec && /h265|hevc/i.test(String(P.source?.url || "")));
  if (!window.dashjs) {
    await ensureScript("vendor/dash.all.min.js", () => !!window.dashjs);
    if (!P || currentPlayer !== P || P.v !== v) return;
  }
  if (!window.dashjs) {
    engineFail(P, "DASH playback could not be loaded. Try another quality.");
    return;
  }
  if (!window.HevcDash && window.HevcDash === undefined) {
    await ensureScript("vendor/hevc/hevc-dash.js", () => !!window.HevcDash);
    if (!P || currentPlayer !== P || P.v !== v) return;
  }
  const player = window.dashjs.MediaPlayer().create();
  P.dash = player;
  try {
    player.updateSettings({
      streaming: {
        abr: {
          initialBitrate: { audio: -1, video: -1 },
          autoSwitchBitrate: { audio: true, video: true },
        },
        buffer: {
          fastSwitchEnabled: true,
          initialBufferLevel: 4,
          stableBufferTime: 20,
          bufferTimeAtTopQuality: 20,
          bufferTimeAtTopQualityLongForm: 30,
        },
        retryAttempts: { MPD: 2, MediaSegment: 3, InitializationSegment: 2 },
      },
      debug: { logLevel: 3 },
    });
  } catch (e) {}

  // HEVC must be wired into dash.js BEFORE the manifest loads; otherwise the
  // audio adaptation set starts while the video track is rejected (audio-only).
  // Attach for every DASH stream when available (codec labels can be missing);
  // only hard-fail to the H.264 fallback when the source is actually HEVC.
  let cleanup = null;
  if (window.HevcDash && window.HevcDash.attachHevcSupport) {
    try {
      const base = new URL("vendor/hevc/", location.href).href;
      cleanup = await window.HevcDash.attachHevcSupport(player, {
        workerUrl: base + "transcode-worker.js",
        wasmUrl: base + "hevc-decode.js",
        wasmBinaryUrl: base + "hevc-decode.wasm",
        poolSize: 2,
        adaptiveCompute: true,
        logLevel: "warn",
      });
    } catch (err) {
      console.warn("HEVC support attach failed:", err);
    }
  }
  if (hevcLikely && typeof cleanup !== "function") {
    if (!P || currentPlayer !== P || P.dash !== player) return;
    try { player.destroy(); } catch (e) {}
    P.dash = null;
    engineFail(P, hevcCopy(P.source, "HEVC transcoder initialization failed"));
    return;
  }
  if (!P || currentPlayer !== P || P.dash !== player) {
    try {
      cleanup?.();
    } catch (e) {}
    return;
  }
  P.hevcCleanup = typeof cleanup === "function" ? cleanup : null;
  player.on(window.dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => {
    if (!P || P.dash !== player) return;
    const infos = player.getBitrateInfoListFor("video") || [];
    P.levels = infos
      .map((b) => ({
        index: b.qualityIndex != null ? b.qualityIndex : infos.indexOf(b),
        height: b.height || Math.round(((b.width || 0) * 9) / 16) || 0,
        bitrate: b.bitrate || 0,
      }))
      .filter((l) => l.height || l.bitrate)
      .sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
    renderQualityMenu();
    if (P.quality !== "auto") applyQuality(P.quality, true);
    P.seeked = false;
    if (P.start > 1) {
      try {
        player.seek(P.start);
        P.seeked = true;
      } catch (e) {}
    }
    v.playbackRate = +pEl("pSpeedR").value || 1;
    if (!P.resumePaused) v.play().catch(() => {});
  });
  player.on(window.dashjs.MediaPlayer.events.ERROR, (ev) => {
    if (!P || P.dash !== player) return;
    const err = ev?.error || {};
    console.warn("DASH error:", err.code, err.message, err);
    if (P.started && err.code !== 27) return;
    const retries = P.dashRetries || 0;
    if (!P.started && retries < 1) {
      P.dashRetries = retries + 1;
      setTimeout(() => {
        if (!P || currentPlayer !== P || P.dash !== player || P.started) return;
        try { player.destroy(); } catch (e) {}
        try { P.hevcCleanup?.(); } catch (e) {}
        P.dash = null;
        P.hevcCleanup = null;
        let nextUrl = url;
        const idx = API_BASES.findIndex((b) => url.startsWith(b + "/"));
        if (API_BASES.length > 1 && idx >= 0) {
          const nextBase = API_BASES[(idx + 1) % API_BASES.length];
          nextUrl = nextBase + url.slice(API_BASES[idx].length);
        }
        initDash(P, nextUrl);
      }, 700);
      return;
    }
    engineFail(P, hevcCopy(P.source, err.message));
  });
  player.initialize(v, url, true);
}

function hevcCopy(source, detail) {
  const codec = source?.codec || "";
  if (isHevc(codec) || /hevc|h265|hvc1|hev1/i.test(String(detail || ""))) {
    return "This title is encoded in H.265/HEVC. This browser can't decode H.265 natively and the built-in HEVC transcoder could not run here. Try Chrome or Edge on desktop, or a device with native HEVC support.";
  }
  return "The stream could not be loaded. Try another quality or title.";
}

const h264FallbackCache = new Map();

async function tryH264Fallback(P) {
  if (!P || !P.ctx || !P.x || P.manualSrc) return false;
  const x = P.x,
    s = P.s,
    e = P.e;
  const se = x.type === "tv" ? s : 0,
    ep = x.type === "tv" ? e : 0;
  const origId = String(
    P.ctx.resolved?.original_subject_id ||
      P.ctx.resolved?.detail_path ||
      P.ctx.resolved?.subject_id ||
      ""
  );
  if (!origId) return false;
  const dubs =
    Array.isArray(P.ctx.resolved?.dubs) && P.ctx.resolved.dubs.length
      ? P.ctx.resolved.dubs
      : P.audioTracks || [];
  const seen = new Set([String(P.audioId || P.ctx.resolved?.subject_id || "")]);
  const ids = [];
  const pushId = (id, name) => {
    id = String(id || "");
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push({ id, name: String(name || "") });
  };
  // Subtitle-only variants tend to be H.264 uploads of the same audio.
  for (const d of dubs) {
    const name = String(d.lanName || d.language || "");
    if (/\bsub/i.test(name)) pushId(d.subjectId || d.subject_id, name);
  }
  for (const d of dubs) pushId(d.subjectId || d.subject_id, d.lanName || d.language || "");
  pushId(origId, "Original Audio");
  const cacheKey = `${x.key}|${s}|${e}`;
  const cached = h264FallbackCache.get(cacheKey);
  const ordered = cached
    ? [{ id: cached, name: "H.264" }, ...ids.filter((o) => o.id !== cached)]
    : ids;
  for (const cand of ordered.slice(0, 12)) {
    try {
      const q = new URLSearchParams({
        detail_path: origId,
        se: String(se),
        ep: String(ep),
        _: String(Date.now()),
      });
      const got = await apiFetchEach(
        `/api/stream/${encodeURIComponent(cand.id)}?${q.toString()}`,
        { cache: "no-store" },
        (j) => !!(j && Array.isArray(j.sources) && j.sources.length)
      );
      const data = got.data || {};
      if (!got.ok || data.preview) continue;
      const sources = (data.sources || []).filter(
        (src) => src && src.url && (src.kind === "mp4" || src.kind === "hls") && isH264(src.codec)
      );
      if (!sources.length) continue;
      if (!P || currentPlayer !== P) return false;
      h264FallbackCache.set(cacheKey, cand.id);
      const at = P.v?.currentTime || P.start || 0;
      const showing = [...(P.v?.textTracks || [])].find(
        (t) => t.mode === "showing" && (t.kind === "subtitles" || t.kind === "captions")
      );
      const opts = {
        quality: P.quality,
        speed: P.v?.playbackRate || 1,
        volume: P.v?.volume ?? 1,
        muted: P.v?.muted ?? false,
        paused: P.v?.paused ?? false,
        subtitle: showing ? { label: showing.label || "", code: showing.language || "" } : null,
      };
      const resolved = {
        ...P.ctx.resolved,
        subject_id: cand.id,
        detail_path: origId,
        original_subject_id: origId,
      };
      playerOpen(x, s, e, P.label, at, null, { resolved, data, sources }, opts);
      if (P && P.x === x) P.fallbackFromHevc = true;
      pvToast(`Playing H.264 video${cand.name ? " · " + cand.name : ""}`);
      return true;
    } catch (err) {}
  }
  return false;
}

function finishEngineFail(P, msg) {
  if (!P || currentPlayer !== P) return;
  const x = P.x,
    label = P.label,
    s = P.s,
    e = P.e;
  keep();
  P = null;
  failPlay(x, s, e, label, { message: msg });
}

function engineFail(P, msg) {
  if (!P || currentPlayer !== P) return;
  if (
    !P.fallbackBusy &&
    !P.manualSrc &&
    !P.fallbackFromHevc &&
    (isHevc(P.source?.codec) || /H\.265|HEVC/i.test(String(msg || "")))
  ) {
    P.fallbackBusy = true;
    const target = P;
    pvToast("Video decode failed — trying H.264 fallback…");
    tryH264Fallback(target)
      .then((ok) => {
        if (ok) return;
        if (target.fallbackBusy) {
          target.fallbackBusy = false;
          finishEngineFail(target, msg);
        }
      })
      .catch(() => {
        if (target.fallbackBusy) {
          target.fallbackBusy = false;
          finishEngineFail(target, msg);
        }
      });
    return;
  }
  finishEngineFail(P, msg);
}
// engine events fire async; engineFail only aborts the active player instance.

function keep() {
  if (!P || !P.v) return;
  const { x, v, s, e, label } = P;
  if (!v.duration || !isFinite(v.duration) || v.currentTime < 1) return;
  if (v.currentTime > v.duration - 30) delete me().progress[x.key];
  else
    me().progress[x.key] = {
      item: slim(x),
      pos: v.currentTime,
      dur: v.duration,
      season: x.type === "tv" ? s : undefined,
      episode: x.type === "tv" ? e : undefined,
      label,
      at: Date.now(),
    };
  save();
}
function closePlayer() {
  const v = P && P.v;
  const was = $("#player").classList.contains("on");
  if (v) {
    try {
      v.pause();
    } catch (e) {}
  }
  keep();
  teardownEngines();
  if (was) closePops();
  P = null;
  currentPlayer = null;
  playNo++;
  const el = $("#player");
  el.classList.remove("on");
  el.classList.remove("yt");
  el.innerHTML = "";
  return was;
}
addEventListener("pagehide", keep);

/* ========== quality ========== */
function updateQualityBadge() {
  const badge = pEl("pQBadge");
  if (!badge || !P) return;
  const h = (P.v && P.v.videoHeight) || 0;
  const txt = h ? `${h}p` : P.quality === "auto" ? "Auto" : `${P.quality}p`;
  if (badge.textContent !== txt) badge.textContent = txt;
}

function renderQualityMenu() {
  if (!P) return;
  const list = pEl("pQList");
  if (!list) return;
  const rows = [];
  const heights = [
    ...new Set(
      (P.levels || [])
        .filter((l) => !l.provisional || P.engine === "src" || P.engine === "hls")
        .map((l) => l.height)
        .filter(Boolean)
    ),
  ].sort((a, b) => b - a);
  const active = String(P.quality);
  rows.push({ value: "auto", label: "Auto", small: "Adaptive", sel: active === "auto" });
  if (P.engine === "dash" && !(P.levels || []).some((l) => !l.provisional)) {
    rows.push({ value: "", label: "Loading qualities…", small: "", sel: false, disabled: true });
  } else if (P.engine === "src" && !P.ctx && P.manualSrc) {
    rows.push({ value: "", label: "Original file", small: "", sel: true, disabled: true });
  } else {
    for (const h of heights) {
      const best = (P.levels || [])
        .filter((l) => l.height === h)
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
      const small =
        best && best.bitrate && !best.provisional ? `${(best.bitrate / 1e6).toFixed(1)} Mbps` : "";
      rows.push({ value: String(h), label: `${h}p`, small, sel: active === String(h) });
    }
  }
  list.innerHTML = rows
    .map(
      (r, i) =>
        `<div class="qrow${r.sel ? " sel" : ""}" data-quality="${esc(r.value)}" data-i="${i}" role="button" tabindex="0"${r.disabled ? ' style="cursor:default;opacity:.75"' : ""}>${esc(r.label)}<small>${esc(r.small)}</small></div>`
    )
    .join("");
  list.querySelectorAll(".qrow").forEach((row) => {
    if (row.dataset.quality === "" || row.dataset.quality == null) return;
    const go = () => {
      applyQuality(row.dataset.quality);
      closePops();
    };
    row.onclick = go;
    row.onkeydown = (ev) => {
      if (ev.key === "Enter") go();
    };
  });
  if (P.engine === "hls" && P.source === null && P.levels.length && P.levels.every((l) => l.provisional)) {
    updateQualityBadge();
  }
}

function applyQuality(val, silent) {
  if (!P) return;
  const want = val === "auto" ? "auto" : parseInt(val, 10) || "auto";
  P.quality = want;
  if (P.engine === "hls") {
    if (P.hls) {
      if (want === "auto") P.hls.currentLevel = -1;
      else {
        const exact = (P.levels || []).filter((l) => l.height === want).sort((a, b) => b.bitrate - a.bitrate)[0];
        const lower = (P.levels || [])
          .filter((l) => l.height && l.height <= want)
          .sort((a, b) => b.height - a.height || b.bitrate - a.bitrate)[0];
        const pick = exact || lower || (P.levels || []).slice().sort((a, b) => a.height - b.height)[0];
        if (pick) {
          if (pick.height && pick.height !== want) P.quality = String(pick.height);
          P.hls.currentLevel = pick.index;
        }
      }
    }
  } else if (P.engine === "dash") {
    if (P.dash) {
      if (want === "auto") {
        try {
          P.dash.setQualityFor("video", -1);
        } catch (e) {}
      } else {
        const exact = (P.levels || []).filter((l) => l.height === want).sort((a, b) => b.bitrate - a.bitrate)[0];
        const lower = (P.levels || [])
          .filter((l) => l.height && l.height <= want)
          .sort((a, b) => b.height - a.height || b.bitrate - a.bitrate)[0];
        const pick = exact || lower || (P.levels || []).slice().sort((a, b) => a.height - b.height)[0];
        if (pick) {
          if (pick.height && pick.height !== want) P.quality = String(pick.height);
          try {
            P.dash.setQualityFor("video", pick.index);
          } catch (e) {}
        }
      }
    }
  } else if (P.engine === "src" && P.ctx) {
    const v = P.v;
    const at = v.currentTime || 0;
    const wasPaused = v.paused;
    const x = P.x;
    const se = x.type === "tv" ? P.s : 0,
      ep = x.type === "tv" ? P.e : 0;
    P.start = at > 1 ? at : 0;
    P.seeked = false;
    v.src = watchUrl(P.ctx.resolved.subject_id, P.ctx.resolved.detail_path, se, ep, want === "auto" ? 0 : want);
    v.load();
    v.playbackRate = +pEl("pSpeedR").value || 1;
    if (!wasPaused) v.play().catch(() => {});
  }
  renderQualityMenu();
  if (!silent) pvToast(want === "auto" ? "Auto quality" : `${want}p`);
}

/* ========== episodes / next ========== */
function loadEpisodes(season) {
  if (!P) return Promise.resolve([]);
  const x = P.x;
  const key = `${x.id}:${season}`;
  if (!epCache.has(key)) {
    const job = tmdb(`/tv/${x.id}/season/${season}`)
      .then((d) => d.episodes || [])
      .catch(() => []);
    epCache.set(key, job);
  }
  return epCache.get(key);
}
function loadEpisodesForSeasons(x) {
  for (const sn of x.seasons || []) {
    const key = `${x.id}:${sn.season_number}`;
    if (!epCache.has(key)) {
      epCache.set(
        key,
        tmdb(`/tv/${x.id}/season/${sn.season_number}`)
          .then((d) => d.episodes || [])
          .catch(() => [])
      );
    }
  }
}
function nextEpInfo() {
  if (!P || P.x.type !== "tv") return null;
  const eps = P.episodes || [];
  const idx = eps.findIndex((ep) => (ep.episode_number || 0) === P.e);
  if (idx >= 0 && idx < eps.length - 1) {
    const n = eps[idx + 1];
    return {
      season: P.s,
      ep: n.episode_number,
      name: n.name || `Episode ${n.episode_number}`,
      overview: n.overview || "",
      still: n.still_path || "",
      runtime: n.runtime,
      air: n.air_date,
      vote: n.vote_average,
    };
  }
  const seasons = P.x.seasons || [];
  const si = seasons.findIndex((sn) => sn.season_number === P.s);
  if (si >= 0 && si < seasons.length - 1) {
    const ns = seasons[si + 1].season_number;
    const cached = epCache.get(`${P.x.id}:${ns}`);
    if (cached && cached.__list && cached.__list.length) {
      const n = cached.__list[0];
      return {
        season: ns,
        ep: n.episode_number || 1,
        name: n.name || `Episode ${n.episode_number || 1}`,
        overview: n.overview || "",
        still: n.still_path || "",
        runtime: n.runtime,
        air: n.air_date,
        vote: n.vote_average,
      };
    }
    return { season: ns, ep: 1, name: `Season ${ns} Episode 1`, overview: "", still: "" };
  }
  return null;
}
function fillNextPopup() {
  if (!P || P.x.type !== "tv") return;
  const h = pEl("pNhc");
  if (!h) return;
  const nx = nextEpInfo();
  if (!nx) {
    h.innerHTML =
      '<div class="nhi" style="padding-top:18px"><div class="nht">You’re up to date</div><div class="nhd">This is the last episode of the season.</div></div>';
    h.onclick = null;
    return;
  }
  const thumb = nx.still ? `url(${IMG}w500${nx.still}), ` : "";
  const year = (nx.air || "").slice(0, 4) || P.x.year || "";
  h.innerHTML =
    `<div class="nhb" style="background-image:${thumb}linear-gradient(150deg,#333,#111)"><span class="lab">NEXT EPISODE</span><span class="pl"><svg viewBox="0 0 24 24"><path d="M6 4l14 8-14 8z"/></svg></span><span class="n">S${nx.season} E${nx.ep}</span></div>` +
    `<div class="nhi"><div class="nht">S${nx.season} E${nx.ep} · ${esc(nx.name)}</div><div class="nhm"><span>${esc(P.x.age || "13+")}</span>${nx.runtime ? `<span>${hm(nx.runtime)}</span>` : ""}<span>${esc(String(year))}</span></div><div class="nhd">${esc(nx.overview)}</div></div>`;
  h.onclick = () => playEpisode(nx.season, nx.ep);
}
function fillNH() {
  if (!P || P.x.type !== "tv") return;
  if (!P.episodes || !P.episodes.length) {
    loadEpisodes(P.s).then((list) => {
      if (!P) return;
      P.episodes = list;
      fillNextPopup();
    });
    return;
  }
  fillNextPopup();
}
function showNext() {
  if (!P) return;
  const nx = nextEpInfo();
  if (!nx) {
    hideNext();
    return;
  }
  const year = (nx.air || "").slice(0, 4) || P.x.year || "";
  const th = pEl("pNextTh");
  if (th) th.style.backgroundImage = nx.still ? `url(${IMG}w300${nx.still})` : "";
  const txt = pEl("pNextTxt");
  if (txt)
    txt.innerHTML = `<b>S${nx.season} E${nx.ep} · ${esc(nx.name)}</b><br>${esc(nx.overview || `Season ${nx.season}`)}<br><small>${esc(String(year))}${nx.runtime ? " · " + hm(nx.runtime) : ""}</small>`;
  pEl("pNext")?.classList.add("on");
}
function hideNext() {
  pEl("pNext")?.classList.remove("on");
}
function playEpisode(season, ep) {
  if (!P) return;
  const x = P.x;
  keep();
  closePops();
  play(x.type, x.id, season, ep);
}
function renderEps() {
  if (!P) return;
  const list = pEl("pEpsList");
  if (!list) return;
  const x = P.x;
  const epsTab = P.episodeTab || "eps";
  pEl("pTEps")?.classList.toggle("on", epsTab === "eps");
  pEl("pLike")?.classList.toggle("on", epsTab === "like");
  const sel = pEl("pSeasonSel");
  if (sel) {
    const seasons = x.seasons || [];
    if (epsTab === "eps" && seasons.length > 1) {
      sel.classList.add("on");
      sel.innerHTML = seasons
        .map(
          (sn) =>
            `<option value="${sn.season_number}" ${sn.season_number === P.episodeSeason ? "selected" : ""}>Season ${sn.season_number}</option>`
        )
        .join("");
    } else {
      sel.classList.remove("on");
    }
  }
  if (epsTab === "like") {
    const rec = uniq([...items(x.d?.recommendations || {}, x.type), ...items(x.d?.similar || {}, x.type)])
      .filter((c) => c.key !== x.key)
      .slice(0, 14);
    if (!rec.length) {
      list.innerHTML = '<div class="ep-load">Nothing to suggest yet.</div>';
      return;
    }
    list.innerHTML = rec
      .map((c) => {
        const bg = c.backdrop || c.poster;
        const img = bg ? `url(${IMG}${c.backdrop ? "w780" : "w500"}${bg})` : "linear-gradient(150deg,#333,#111)";
        return `<div class="ec" data-like="${c.type}/${c.id}"><div class="eth" style="background-image:${img}"><span class="ei"><svg viewBox="0 0 24 24"><path d="M6 4l14 8-14 8z"/></svg></span></div><div class="et">${esc(c.title)}</div><div class="em"><span>${esc(String(c.year || ""))}</span><span>${c.type === "tv" ? "Series" : "Movie"}</span>${c.vote ? `<span>★ ${esc(String(c.vote))}</span>` : ""}</div><div class="ed">${esc(c.overview || "")}</div></div>`;
      })
      .join("");
    list.querySelectorAll("[data-like]").forEach((card) => {
      card.onclick = () => {
        const [type, id] = card.dataset.like.split("/");
        const target = known.get(`${type}:${id}`) || card;
        play(type, id);
      };
    });
    return;
  }

  // Episodes tab
  const wantSeason = P.episodeSeason || P.s;
  const cached = epCache.get(`${x.id}:${wantSeason}`);
  if (!cached) {
    list.innerHTML = '<div class="ep-load">Loading episodes…</div>';
    loadEpisodes(wantSeason).then((epList) => {
      if (!P || P.x !== x) return;
      if (P.episodeSeason === wantSeason) P.episodes = epList;
      if (P.episodeTab === "eps" && pEl("pEps")?.classList.contains("on")) renderEps();
      if (P.episodeSeason === P.s) fillNextPopup();
    });
    return;
  }
  cached.then((epList) => {
    if (!P || P.x !== x || P.episodeSeason !== wantSeason || P.episodeTab !== "eps") return;
    if (P.episodeSeason === P.s) P.episodes = epList;
    const curProg = me().progress[x.key];
    list.innerHTML = epList
      .map((ep) => {
        const n = ep.episode_number || 1;
        const on = wantSeason === P.s && n === P.e;
        const pr =
          curProg && curProg.season === wantSeason && curProg.episode === n && curProg.dur
            ? Math.min(100, Math.round((curProg.pos / curProg.dur) * 100))
            : 0;
        const thumb = ep.still_path ? `url(${IMG}w500${ep.still_path}), ` : "";
        const year = (ep.air_date || "").slice(0, 4) || x.year || "";
        const meta = [];
        if (ep.vote_average) meta.push(`★ ${Number(ep.vote_average).toFixed(1)}`);
        if (ep.runtime) meta.push(hm(ep.runtime));
        if (year) meta.push(String(year));
        return `<div class="ec" data-ep="${n}"><div class="eth" style="background-image:${thumb}linear-gradient(150deg,#2a2a2a,#101010)"><span class="dots">&bull;<br>&bull;<br>&bull;</span><span class="n">${n}</span><span class="ei">${on ? '<svg class="eq" viewBox="0 0 24 24"><rect x="4" y="6" width="3" height="14"/><rect x="9" y="3" width="3" height="17"/><rect x="14" y="8" width="3" height="12"/><rect x="19" y="11" width="3" height="9"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M6 4l14 8-14 8z"/></svg>'}</span>${pr ? `<span class="pbar"><i style="width:${pr}%"></i></span>` : ""}</div><div class="et">${n}. ${esc(ep.name || "Episode " + n)}</div><div class="em"><span>${esc(x.age || "13+")}</span>${meta.map((m) => `<span>${esc(m)}</span>`).join("")}</div><div class="ed">${esc(ep.overview || "")}</div></div>`;
      })
      .join("");
    list.querySelectorAll("[data-ep]").forEach((card) => {
      card.onclick = () => {
        const n = +card.dataset.ep;
        if (wantSeason === P.s && n === P.e) {
          closePops();
          return;
        }
        playEpisode(wantSeason, n);
      };
    });
  });
}

/* ========== audio / subtitles ========== */
async function switchAudio(track) {
  if (!P || !P.v || !P.ctx || P.manualSrc) return;
  const P0 = P;
  const v0 = P0.v;
  const newId = String(track.subject_id || "");
  const curId = String(P0.audioId || P0.ctx?.resolved?.subject_id || "");
  if (!newId || newId === curId || P0.audioSwitching) return;
  const at = v0.currentTime || 0;
  const wasPaused = v0.paused;
  const showing = [...(v0.textTracks || [])].find(
    (t) => t.mode === "showing" && (t.kind === "subtitles" || t.kind === "captions")
  );
  const opts = {
    quality: P0.quality,
    speed: +pEl("pSpeedR")?.value || v0.playbackRate || 1,
    volume: v0.volume,
    muted: v0.muted,
    paused: wasPaused,
    subtitle: showing ? { label: showing.label || "", code: showing.language || "" } : null,
  };
  P0.audioSwitching = newId;
  buildTracks();
  closePops();
  pvToast("Switching audio…");
  try {
    const x = P0.x,
      s = P0.s,
      e = P0.e,
      label = P0.label;
    const se = x.type === "tv" ? s : 0,
      ep = x.type === "tv" ? e : 0;
    const origId = String(P0.ctx?.resolved?.original_subject_id || P0.ctx?.resolved?.detail_path || P0.ctx?.resolved?.subject_id || "");
    const q = new URLSearchParams({
      detail_path: origId || newId,
      se: String(se),
      ep: String(ep),
      _: String(Date.now()),
    });
    const got = await apiFetchEach(
      `/api/stream/${encodeURIComponent(newId)}?${q.toString()}`,
      { cache: "no-store" },
      (j) => !!(j && Array.isArray(j.sources) && j.sources.length)
    );
    const data = got.data || {};
    if (!P || P !== P0) return;
    const sources = (data.sources || []).filter((src) => src && src.url);
    if (!got.ok || !sources.length) {
      P0.audioSwitching = null;
      pvToast("That audio version isn't available for this episode.");
      buildTracks();
      return;
    }
    audioPrefs.set(x.key, { subject_id: newId, language: track.language || "" });
    const resolved = {
      ...(P0.ctx?.resolved || {}),
      subject_id: newId,
      detail_path: origId || newId,
      original_subject_id: origId || newId,
    };
    playerOpen(x, s, e, label, at, null, { resolved, data, sources }, opts);
    pvToast(`Audio: ${track.language || "selected"}${data.preview ? " (preview only)" : ""}`);
  } catch (err) {
    if (P === P0) {
      P0.audioSwitching = null;
      pvToast("Couldn't switch audio. Try again.");
      buildTracks();
    }
  }
}

function buildTracks() {
  if (!P) return;
  const v = P.v;
  const A = pEl("pAudioList"),
    S = pEl("pSubList");
  if (!A || !S) return;
  A.innerHTML = "";
  S.innerHTML = "";
  const mkOpt = (list, txt, sel, fn) => {
    const d = document.createElement("div");
    d.className = "opt" + (sel ? " sel" : "");
    d.textContent = txt;
    d.setAttribute("role", "button");
    d.tabIndex = 0;
    d.onclick = fn;
    d.onkeydown = (ev) => {
      if (ev.key === "Enter") fn();
    };
    list.appendChild(d);
  };
  const tracks = (P.audioTracks || []).slice();
  if (!tracks.length && P.audioId) {
    tracks.push({ subject_id: P.audioId, language: "Original Audio", original: true });
  }
  if (!tracks.length && P.manualSrc) {
    tracks.push({ subject_id: "", language: "Default audio", original: true });
  }
  const curId = String(P.audioId || "");
  const busyId = P.audioSwitching ? String(P.audioSwitching) : "";
  for (const tr of tracks) {
    const id = String(tr.subject_id || "");
    const active = id === curId;
    const txt = (tr.language || tr.code || "Audio").trim() + (busyId && busyId === id ? " …" : "");
    mkOpt(A, txt, active, () => {
      if (busyId || active) return;
      switchAudio(tr);
    });
  }
  // In-manifest alternate audio renditions (HLS/DASH) when present.
  const hlsTr = P.engine === "hls" && P.hls && Array.isArray(P.hls.audioTracks) ? P.hls.audioTracks : [];
  const natTr = v.audioTracks;
  if (hlsTr.length > 1) {
    const sep = document.createElement("div");
    sep.className = "opt-sep";
    sep.textContent = "Stream audio";
    A.appendChild(sep);
    hlsTr.forEach((t, i) => {
      mkOpt(A, t.name || t.lang || "Audio track " + (i + 1), P.hls.audioTrack === i, () => {
        try {
          P.hls.audioTrack = i;
        } catch (e) {}
        buildTracks();
      });
    });
  } else if (natTr && natTr.length > 1) {
    for (let i = 0; i < natTr.length; i++) {
      mkOpt(A, natTr[i].label || natTr[i].language || "Track " + (i + 1), natTr[i].enabled, () => {
        for (let j = 0; j < natTr.length; j++) natTr[j].enabled = j === i;
        buildTracks();
      });
    }
  }
  const tt = [...(v.textTracks || [])].filter((t) => t.kind === "subtitles" || t.kind === "captions");
  const anyOn = tt.some((t) => t.mode === "showing");
  mkOpt(S, "Off", !anyOn, () => {
    tt.forEach((t) => (t.mode = "disabled"));
    P.subCode = "off";
    buildTracks();
  });
  tt.forEach((t, i) => {
    mkOpt(S, t.label || "Subtitle " + (i + 1), t.mode === "showing", () => {
      tt.forEach((x, j) => (x.mode = j === i ? "showing" : "disabled"));
      P.subCode = t.language || t.label || String(i);
      buildTracks();
    });
  });
  const up = document.createElement("label");
  up.className = "opt";
  up.textContent = "＋ Load .vtt / .srt file";
  const inp = document.createElement("input");
  inp.type = "file";
  inp.accept = ".vtt,.srt";
  inp.hidden = true;
  up.appendChild(inp);
  inp.onchange = () => {
    const f = inp.files[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = () => {
      let txt = r.result;
      if (!/^WEBVTT/.test(txt))
        txt = "WEBVTT\n\n" + txt.replace(/\r/g, "").replace(/(\d+:\d+:\d+),(\d+)/g, "$1.$2");
      const tr = document.createElement("track");
      tr.kind = "subtitles";
      tr.label = f.name.replace(/\.\w+$/, "");
      tr.src = URL.createObjectURL(new Blob([txt], { type: "text/vtt" }));
      tr.default = true;
      v.appendChild(tr);
      setTimeout(() => {
        const all = [...(v.textTracks || [])].filter((t) => t.kind === "subtitles" || t.kind === "captions");
        all.forEach((t, j) => (t.mode = j === all.length - 1 ? "showing" : "disabled"));
        buildTracks();
      }, 200);
    };
    r.readAsText(f);
  };
  S.appendChild(up);
}

/* player keyboard shortcuts */
document.addEventListener("keydown", (e) => {
  if (!P || !P.v || !$("#player").classList.contains("on") || !P.ui) return;
  const t = e.target;
  if (/INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
  const v = P.v;
  const dark = t.tagName === "BUTTON" || t.tagName === "A" || t.hasAttribute?.("role");
  wake();
  if (e.key === " " || ((e.key === "k" || e.key === "K") && !dark)) {
    e.preventDefault();
    v.paused ? v.play().catch(() => {}) : v.pause();
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    v.currentTime = Math.min(v.duration || 1e9, (v.currentTime || 0) + 10);
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    v.currentTime = Math.max(0, (v.currentTime || 0) - 10);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    v.volume = Math.min(1, Math.round((v.volume + 0.1) * 10) / 10);
    v.muted = false;
    pvToast(`Volume ${Math.round(v.volume * 100)}%`);
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    v.volume = Math.max(0, Math.round((v.volume - 0.1) * 10) / 10);
    pvToast(`Volume ${Math.round(v.volume * 100)}%`);
  } else if (e.key === "f" || e.key === "F") {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if ($("#player").requestFullscreen) $("#player").requestFullscreen().catch(() => {});
    else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
  } else if (e.key === "m" || e.key === "M") {
    v.muted = !v.muted;
  } else if (e.key === "Escape") {
    if (anyPop()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      closePops();
    }
  }
});

function waitFor(key) {
  return new Promise((ok, no) => {
    let n = 0;
    const i = setInterval(() => {
      if (current?.key === key) {
        clearInterval(i);
        ok();
      } else if (++n > 80) {
        clearInterval(i);
        no();
      }
    }, 100);
  });
}



/* ========== sidebar ========== */
function setMenu(open) {
  const d = $("#drawer"),
    b = $('[data-act="menu"]');
  if (open) {
    let i = 0;
    const link = (r, n, cls = "") => `<button class="${cls} ${route === r ? "on" : ""}" data-go="${r}" style="--i:${i++}">${n}</button>`;
    d.innerHTML = `<nav aria-label="Menu">${link("home", "Home")}${link("hub/series", "Series")}${link("hub/movies", "Movies")}${link("hub/anime", "Anime")}${link("categories", "Categories")}<hr>${["Comedy", "Drama", "Fantasy", "Sci-Fi", "Family", "Action", "Crime", "Horror", "Romance", "Thriller", "Documentary", "Animation"].map((g) => link("genre/" + g, LABEL[g] || g, "sub")).join("")}<hr>${link("hub/kdrama", "K-Drama", "sub")}${link("mylist", "My List", "sub")}</nav>`;
  }
  d.classList.toggle("on", open);
  document.body.classList.toggle("menu", open);
  if (b) {
    b.innerHTML = open ? '<b class="x">✕</b>' : icon("menu");
    b.setAttribute("aria-label", open ? "Close menu" : "Menu");
    b.setAttribute("aria-expanded", open);
  }
}

/* ========== motion ========== */
const reveal =
  "IntersectionObserver" in window
    ? new IntersectionObserver(
        (l) =>
          l.forEach((e) => {
            if (e.isIntersecting) {
              e.target.classList.add("seen");
              reveal.unobserve(e.target);
            }
          }),
        { rootMargin: "0px 0px -5% 0px" }
      )
    : null;
if (reveal)
  new MutationObserver(() => app.querySelectorAll("section:not(.rv),.feature:not(.rv)").forEach((el) => {
    el.classList.add("rv");
    reveal.observe(el);
  })).observe(app, { childList: true, subtree: true });
const loaded = (e) => {
  if (e.target.tagName === "IMG") e.target.classList.add("ld");
};
document.addEventListener("load", loaded, true);
document.addEventListener("error", loaded, true);
let sx = null,
  sy = 0;
document.addEventListener(
  "touchstart",
  (e) => {
    sx = e.target.closest("#hero") ? e.touches[0].clientX : null;
    sy = e.touches[0].clientY;
  },
  { passive: true }
);
document.addEventListener(
  "touchend",
  (e) => {
    if (sx == null || heroList.length < 2) return;
    const dx = e.changedTouches[0].clientX - sx,
      dy = e.changedTouches[0].clientY - sy;
    sx = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      slide((heroI + (dx < 0 ? 1 : heroList.length - 1)) % heroList.length);
      startHero();
    }
  },
  { passive: true }
);

/* quick menu on posters */
function cardMenu(key) {
  const x = known.get(key) || me().list.concat(me().seen).find((y) => y.key === key) || me().progress[key]?.item;
  if (!x) return;
  const inList = me().list.some((y) => y.key === key);
  dlg.dataset.key = key;
  modal(`<h3>${esc(x.title)}</h3><div class="sheet"><button data-act="cardPlay">▶ Play</button><button data-act="cardList">${inList ? "✓ Remove from My List" : "+ Add to My List"}</button><button data-go="title/${x.type}/${x.id}">ⓘ More info</button>${me().progress[key] ? '<button data-act="cardForget">✕ Remove from Continue Watching</button>' : ""}</div>`);
}
const dlgItem = () => {
  const k = dlg.dataset.key;
  return known.get(k) || me().list.concat(me().seen).find((y) => y.key === k) || me().progress[k]?.item;
};

/* ========== dialogs and events ========== */
const dlg = $("#dlg");
function modal(h) {
  dlg.innerHTML = h + '<div class="btns"><button class="btn" data-act="closeDlg">Close</button></div>';
  if (!dlg.open) dlg.showModal();
}
const acts = {
  menu() {
    setMenu(!$("#drawer").classList.contains("on"));
  },
  profiles() {
    modal(`<h3>Who's watching?</h3><div class="people">${DB.profiles.map((p) => `<button data-profile="${p.id}"><span class="av" style="background:${p.color};${p.id === DB.current ? "outline:3px solid #fff" : ""}">${esc(p.name[0].toUpperCase())}</span>${esc(p.name)}</button>`).join("")}</div><form id="newp"><input name="n" placeholder="New profile name" required maxlength="14"><button class="btn p">Add profile</button></form>`);
  },
  closeDlg() {
    dlg.close();
  },
  cardPlay() {
    const x = dlgItem();
    dlg.close();
    play(x.type, x.id);
  },
  cardList() {
    toast(toggleList(dlgItem()) ? "Added to My List" : "Removed from My List");
    dlg.close();
    if (route === "mylist") render();
  },
  cardForget() {
    delete me().progress[dlg.dataset.key];
    save();
    dlg.close();
    render();
  },
  close() {
    closePlayer();
    render();
  },
  retry() {
    render();
  },
  more() {
    more?.();
  },
  list() {
    toast(toggleList(current) ? "Added to My List" : "Removed from My List");
    drawDetail(token);
  },
  like() {
    const l = me().likes;
    l[current.key] ? delete l[current.key] : (l[current.key] = 1);
    save();
    drawDetail(token);
  },
  trailer() {
    const v = current.videos?.[0];
    if (!v) return toast("No trailer yet");
    closePlayer();
    youtube(v.key, current.title, v.name);
  },
  restart() {
    delete me().progress[current.key];
    save();
    drawDetail(token);
    play(current.type, current.id);
  },
  link() {
    const tv = current.type === "tv";
    modal(`<h3>Your video for ${esc(current.title)}</h3><form id="link">${tv ? `<input name="s" type="number" min="1" value="${season}" aria-label="Season" required><input name="e" type="number" min="1" value="1" aria-label="Episode" required>` : ""}<input name="u" type="url" placeholder="https://…/video.mp4 (empty removes it)" ${tv ? "" : `value="${esc(DB.videos[current.key] || "")}"`}><button class="btn p">Save</button></form><p class="note" style="margin-left:0">Use a direct .mp4 or .webm link you have the right to stream.</p>`);
  },
  about() {
    modal("<h3>About</h3><p>Banoit shows movie and series information from TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB.</p>");
  },
  reset() {
    modal('<h3>Reset everything?</h3><p>Removes profiles, lists, progress and your video links.</p><div class="btns"><button class="btn p" data-act="doReset">Yes, reset</button></div>');
  },
  doReset() {
    DB = fresh();
    save();
    dlg.close();
    go("home");
    toast("Data reset");
  },
  clearRecent() {
    me().recent = [];
    save();
    results();
  },
  clearSearch() {
    S = freshS();
    searchPage();
    $("#q")?.focus();
  },
  retrySearch() {
    results();
  },
  voice() {
    try {
      const R = window.SpeechRecognition || window.webkitSpeechRecognition,
        rec = new R();
      rec.lang = "en-US";
      rec.onresult = (e) => {
        S.q = e.results[0][0].transcript;
        const i = $("#q");
        if (i) i.value = S.q;
        remember(S.q);
        results();
      };
      rec.onerror = () => toast("Voice search is not available here");
      rec.start();
      toast("Listening…");
    } catch (e) {
      toast("Voice search is not available here");
    }
  },
};
document.addEventListener("click", (e) => {
  if (e.target.id === "drawer" || e.target.tagName === "NAV") return setMenu(false);
  const b = e.target.closest("[data-menu],[data-go],[data-act],[data-play],[data-tab],[data-dot],[data-scroll],[data-type],[data-q],[data-hubtab],[data-profile],[data-yt]");
  if (!b) return;
  const d = b.dataset;
  if (d.menu) cardMenu(d.menu);
  else if (d.go != null) {
    if (route.startsWith("search")) remember(S.q);
    if (d.go.startsWith("search")) S = freshS();
    if (dlg.open) dlg.close();
    if ($("#player").classList.contains("on")) closePlayer();
    go(d.go);
    if (d.go === "search") $("#q")?.focus();
  } else if (d.act) acts[d.act]?.();
  else if (d.play) {
    const [type, id] = d.play.split("/");
    play(type, id, +d.s || 0, +d.e || 0);
  } else if (d.yt) youtube(d.yt, current.title, "Extra");
  else if (d.tab) {
    tab = d.tab;
    const y = scrollY;
    drawDetail(token);
    scrollTo(0, y);
  } else if (d.dot != null) slide(+d.dot);
  else if (d.scroll) {
    const r = b.parentElement.querySelector(".row");
    r.scrollBy({ left: d.scroll * r.clientWidth * 0.8, behavior: "smooth" });
  } else if (d.type != null) {
    S.type = d.type;
    document.querySelectorAll("#seg button").forEach((x) => x.classList.toggle("on", x === b));
    results();
  } else if (d.q != null) {
    S.q = d.q;
    $("#q").value = d.q;
    remember(d.q);
    results();
  } else if (d.hubtab) {
    hubTab = d.hubtab;
    render();
  } else if (d.profile) {
    DB.current = d.profile;
    save();
    dlg.close();
    current = null;
    go("home");
  }
});
document.addEventListener("input", (e) => {
  if (e.target.id === "q") {
    S.q = e.target.value;
    clearTimeout(typeT);
    typeT = setTimeout(results, 350);
  }
});
document.addEventListener("change", (e) => {
  if (e.target.id === "fg") {
    S.genre = e.target.value;
    results();
  }
  if (e.target.id === "fs") {
    S.sort = e.target.value;
    results();
  }
  if (e.target.id === "season") {
    season = +e.target.value;
    drawTab(token).catch(() => toast("Could not load that season"));
  }
});
document.addEventListener("submit", (e) => {
  e.preventDefault();
  const v = Object.fromEntries(new FormData(e.target));
  if (e.target.id === "newp" && v.n.trim()) {
    const id = "p" + Date.now();
    DB.profiles.push(profile(id, v.n.trim(), AVATARS[DB.profiles.length % AVATARS.length]));
    DB.current = id;
    save();
    dlg.close();
    current = null;
    go("home");
  }
  if (e.target.id === "link") {
    const k = vkey(current, +v.s, +v.e);
    if (!v.u) {
      delete DB.videos[k];
      toast("Link removed");
    } else if (/^https?:\/\//i.test(v.u)) {
      DB.videos[k] = v.u;
      toast("Video saved");
    } else return toast("Use an http or https link");
    save();
    dlg.close();
  }
});
document.addEventListener("keydown", (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(e.target.tagName);
  if (e.key === "Escape") {
    if (dlg.open) {
      dlg.close();
      return;
    }
    if (closePlayer()) render();
    setMenu(false);
  } else if (e.key === "/" && !typing) {
    e.preventDefault();
    S = freshS();
    go("search");
    $("#q").focus();
  } else if (e.key === "Enter" && e.target.id === "q") {
    remember(S.q);
    results();
    e.target.blur();
  }
});
addEventListener("scroll", () => $("#hd").classList.toggle("solid", scrollY > 30), { passive: true });
route = location.hash.slice(1) || "home";
render();

/* Category tile pictures: one popular backdrop per genre, no repeats */
const tileArt = {},
  tileUsed = new Set();
function fillTiles() {
  document.querySelectorAll('.tile[data-go^="genre/"]:not([data-art])').forEach((el) => {
    const g = el.dataset.go.slice(6);
    if (!G[g]) return;
    el.dataset.art = 1;
    tileArt[g] ||= tmdb("/discover/movie", { with_genres: G[g][0], sort_by: "popularity.desc", "vote_count.gte": 500 }).then((d) => {
      const m = d.results.find((r) => r.backdrop_path && !tileUsed.has(r.backdrop_path));
      if (!m) return "";
      tileUsed.add(m.backdrop_path);
      return IMG + "w500" + m.backdrop_path;
    });
    tileArt[g]
      .then((src) => {
        if (src) el.insertAdjacentHTML("afterbegin", `<img alt="" loading="lazy" src="${src}">`);
      })
      .catch(() => {
        delete tileArt[g];
      });
  });
}
new MutationObserver(fillTiles).observe(document.body, { childList: true, subtree: true });
fillTiles();

/* ========== Who's watching, create profile, avatars, kids mode ========== */
const who = document.createElement("div");
who.id = "who";
who.innerHTML = `<video muted loop autoplay playsinline src="assets/who.mp4"></video><div id="wp"></div>`;
document.body.append(who);
let draft,
  editing = false;
const wp = () => who.querySelector("#wp");
const face = (p) => (p.pic ? `<img alt="" src="${p.pic}">` : p.name ? `<i style="background:${p.color}">${esc(p.name[0].toUpperCase())}</i>` : `<i>?</i>`);
function showWho() {
  who.classList.add("on");
  who.querySelector("video").play().catch(() => {});
  document.body.style.overflow = "hidden";
  wp().innerHTML = `<h2>Who's Watching?</h2><div class="pl">${DB.profiles.map((p) => `<button data-w="${editing ? "edit" : "pick"}" data-id="${p.id}"><span>${face(p)}</span>${editing ? "✎ " : ""}${esc(p.name)}${p.kids ? "<small>Kids</small>" : ""}</button>`).join("")}<button data-w="new"><span><i>+</i></span>New Profile</button></div><button class="wb" data-w="toggle">${editing ? "Done" : "Edit"}</button>`;
}
function hideWho() {
  who.classList.remove("on");
  who.querySelector("video").pause();
  document.body.style.overflow = "";
  editing = false;
}
function showForm() {
  const d = draft;
  wp().innerHTML = `<form id="pf"><h2>${d.id ? "Edit" : "Create"} Profile</h2><button type="button" class="pa" data-w="avatars">${face(d)}<b>✎</b></button>
  <label>Profile Name<input name="n" required maxlength="14" value="${esc(d.name)}"></label>
  <label class="kid"><span>Kids Mode<small>Shows mainly family and animation titles.</small></span><input type="checkbox" name="kids" ${d.kids ? "checked" : ""}></label>
  <label>Birthdate (optional)<input type="date" name="birth" value="${d.birth || ""}"></label>
  <label>Gender (optional)<select name="gender">${["", "Female", "Male", "Other"].map((g) => `<option value="${g}" ${d.gender === g ? "selected" : ""}>${g || "Prefer not to say"}</option>`).join("")}</select></label>
  <p><small>Saved only in this browser. Under 18 turns on Kids Mode.</small></p>
  <div class="two"><button class="wb p">Save</button><button type="button" class="wb" data-w="back">Cancel</button></div>
  ${d.id && DB.profiles.length > 1 ? '<button type="button" class="wb" data-w="del">Delete profile</button>' : ""}</form>`;
  who.scrollTop = 0;
}
function keepWhoForm() {
  const f = who.querySelector("#pf");
  if (!f) return;
  Object.assign(draft, { name: f.n.value, kids: f.kids.checked, birth: f.birth.value, gender: f.gender.value });
}
const picBtn = (src) => `<button data-w="set" data-src="${src}"><img alt="" loading="lazy" src="${src}"></button>`;
function showAvatars() {
  const rows = draft.kids
    ? [["Cartoons", "tv", { with_genres: 16, with_networks: 56 }], ["Family films", "movie", { with_genres: 10751 }]]
    : [["Cartoons", "tv", { with_genres: 16, with_networks: 56 }], ["Family films", "movie", { with_genres: 10751 }], ["Action", "movie", { with_genres: 28 }], ["Series", "tv", { with_genres: 18 }]];
  wp().innerHTML = `<h2>Choose an Avatar</h2><h3>Favourites</h3><div class="avr">${(draft.kids ? PICS.slice(0, 4) : PICS).map(picBtn).join("")}</div>${rows.map((r, i) => `<h3>${r[0]}</h3><div class="avr" id="av${i}"></div>`).join("")}<button class="wb" data-w="form">Skip</button>`;
  rows.forEach(([, t, q], i) =>
    tmdb("/discover/" + t, { ...q, sort_by: "popularity.desc" })
      .then((r) => {
        const el = who.querySelector("#av" + i);
        if (el) el.innerHTML = r.results.filter((x) => x.poster_path).map((x) => picBtn(IMG + "w342" + x.poster_path)).join("");
      })
      .catch(() => {})
  );
}
function enterProfile(id) {
  DB.current = id;
  save();
  hideWho();
  current = null;
  try {
    sessionStorage.setItem("who", "1");
  } catch (e) {}
  go("home");
}
who.addEventListener("click", (e) => {
  e.stopPropagation();
  const b = e.target.closest("[data-w]");
  if (!b) return;
  const { w, id, src } = b.dataset;
  if (w === "pick") enterProfile(id);
  else if (w === "toggle") {
    editing = !editing;
    showWho();
  } else if (w === "new") {
    draft = { name: "", kids: false, gender: "" };
    showForm();
  } else if (w === "edit") {
    draft = { ...DB.profiles.find((p) => p.id === id) };
    showForm();
  } else if (w === "avatars") {
    keepWhoForm();
    showAvatars();
  } else if (w === "set") {
    draft.pic = src;
    showForm();
  } else if (w === "form") showForm();
  else if (w === "back") showWho();
  else if (w === "del" && b.dataset.sure) {
    DB.profiles = DB.profiles.filter((p) => p.id !== draft.id);
    if (DB.current === draft.id) DB.current = DB.profiles[0].id;
    save();
    showWho();
  } else if (w === "del") {
    b.dataset.sure = 1;
    b.textContent = "Tap again to delete";
  }
});
who.addEventListener("submit", (e) => {
  e.preventDefault();
  e.stopPropagation();
  keepWhoForm();
  const name = draft.name.trim();
  if (!name) return;
  if (draft.birth && (Date.now() - new Date(draft.birth)) / 31557600000 < 18) draft.kids = true;
  let p = DB.profiles.find((x) => x.id === draft.id);
  if (!p) {
    p = profile("p" + Date.now(), name, AVATARS[DB.profiles.length % AVATARS.length]);
    DB.profiles.push(p);
  }
  const { id, ...rest } = draft;
  Object.assign(p, rest, { name });
  save();
  showWho();
});
acts.profiles = () => {
  setMenu(false);
  showWho();
};
let seenWho;
try {
  seenWho = sessionStorage.getItem("who");
} catch (e) {}
if (!seenWho) showWho();

/* ========== TV mode: remote navigation and on-screen search keyboard ========== */
let tvOn;
try {
  tvOn = localStorage.getItem("tv");
} catch (e) {}
tvOn = tvOn == null ? /TV|AFT|BRAVIA|Web0S|Tizen|CrKey/.test(navigator.userAgent) : tvOn === "1";
const SEL = 'button,a[href],input,select,[tabindex]:not([tabindex="-1"])';
const scope = () => (who.classList.contains("on") ? wp() : dlg.open ? dlg : $("#drawer").classList.contains("on") ? $("#drawer") : document.body);
const usable = () =>
  [...scope().querySelectorAll(SEL)].filter(
    (e) => e.getClientRects().length && !e.disabled && getComputedStyle(e).visibility !== "hidden" && (scope() !== document.body || !e.closest("#who,#drawer"))
  );
function focusEl(e) {
  e.focus({ preventScroll: true });
  e.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
}
function move(dir) {
  const all = usable(),
    cur = document.activeElement;
  if (!all.includes(cur)) {
    if (all[0]) focusEl(all[0]);
    return;
  }
  const a = cur.getBoundingClientRect(),
    h = dir === "Left" || dir === "Right",
    sign = dir === "Left" || dir === "Up" ? -1 : 1;
  let best,
    score = Infinity;
  for (const e of all) {
    if (e === cur) continue;
    const b = e.getBoundingClientRect();
    const dx = b.x + b.width / 2 - a.x - a.width / 2,
      dy = b.y + b.height / 2 - a.y - a.height / 2;
    if ((h ? dx : dy) * sign <= 4) continue;
    const gap = h ? Math.max(0, b.top - a.bottom, a.top - b.bottom) : Math.max(0, b.left - a.right, a.left - b.right);
    if (h && gap > 0 && !!e.closest("#res") === !!cur.closest("#res")) continue;
    const n = Math.abs(h ? dx : dy) + gap * 3 + Math.abs(h ? dy : dx) * 0.2;
    if (n < score) {
      score = n;
      best = e;
    }
  }
  if (best) focusEl(best);
}
document.addEventListener("keydown", (e) => {
  if (!tvOn || ($("#player").getClientRects().length && $("#player").childElementCount)) return;
  const t = e.target,
    text = t.tagName === "INPUT" && !t.readOnly && t.type !== "checkbox";
  if (e.key.startsWith("Arrow")) {
    if (text && /Left|Right/.test(e.key)) return;
    e.preventDefault();
    move(e.key.slice(5));
  } else if (e.key === "Enter" && t.type === "checkbox") {
    e.preventDefault();
    t.click();
  } else if ((e.key === "Backspace" && !text) || e.key === "GoBack") {
    e.preventDefault();
    if (dlg.open) dlg.close();
    else if (!who.classList.contains("on")) history.back();
  }
});
function tvDress() {
  const pl = who.querySelector("#wp .pl");
  if (pl && !who.querySelector("#tvb")) {
    const b = document.createElement("button");
    b.id = "tvb";
    b.className = "wb";
    b.textContent = "TV mode: " + (tvOn ? "On" : "Off");
    b.onclick = (ev) => {
      ev.stopPropagation();
      tvOn = !tvOn;
      try {
        localStorage.setItem("tv", tvOn ? "1" : "0");
      } catch (e) {}
      document.body.classList.toggle("tv", tvOn);
      b.textContent = "TV mode: " + (tvOn ? "On" : "Off");
    };
    wp().append(b);
  }
  const box = document.querySelector(".page.search .sbox");
  if (box) {
    const q = $("#q");
    q.readOnly = tvOn;
    if (tvOn && !$("#kb")) {
      const k = document.createElement("div");
      k.id = "kb";
      k.innerHTML = [..."abcdefghijklmnopqrstuvwxyz1234567890", "Space", "Delete", "Clear"].map((c) => `<button data-k="${c}">${c}</button>`).join("");
      k.onclick = (ev) => {
        const c = ev.target.dataset.k;
        if (!c) return;
        ev.stopPropagation();
        S.q = c === "Delete" ? S.q.slice(0, -1) : c === "Clear" ? "" : S.q + (c === "Space" ? " " : c);
        q.value = S.q;
        clearTimeout(typeT);
        typeT = setTimeout(results, 350);
      };
      box.after(k);
    } else if (!tvOn) $("#kb")?.remove();
  }
  if (tvOn && (!document.activeElement || document.activeElement === document.body || !document.activeElement.getClientRects().length)) {
    const f = usable()[0];
    if (f) f.focus({ preventScroll: true });
  }
}
document.body.classList.toggle("tv", tvOn);
new MutationObserver(tvDress).observe(document.body, { childList: true, subtree: true });
tvDress();

/* TV remote buttons: Back, play/pause, rewind, forward, menu and search (Samsung, LG, Android TV codes) */
addEventListener(
  "keydown",
  (e) => {
    if (!tvOn) return;
    const k = e.key,
      c = e.keyCode,
      v = $("#player video");
    const open = $("#player").childElementCount && $("#player").getClientRects().length;
    const back = c === 10009 || c === 461 || k === "GoBack" || k === "BrowserBack" || (open && (k === "Escape" || k === "Backspace"));
    const toggle = k === "MediaPlayPause" || c === 10252 || c === 179;
    let used = true;
    if (back) {
      if (open) {
        closePlayer();
        render();
      } else if (dlg.open) dlg.close();
      else if ($("#drawer").classList.contains("on")) setMenu(false);
      else if (who.classList.contains("on")) {
        if (wp().querySelector("#pf,.avr")) showWho();
        else used = false;
      } else if (route !== "home") history.back();
      else used = false;
    } else if (v && (toggle || k === "MediaPlay" || c === 415 || k === "MediaPause" || c === 19)) (k === "MediaPlay" || c === 415 || (toggle && v.paused)) ? v.play() : v.pause();
    else if (v && (k === "MediaRewind" || c === 412)) v.currentTime -= 10;
    else if (v && (k === "MediaFastForward" || c === 417)) v.currentTime += 10;
    else if (!open && !who.classList.contains("on") && (k === "ContextMenu" || c === 403)) setMenu(!$("#drawer").classList.contains("on"));
    else if (!open && !who.classList.contains("on") && (k === "BrowserSearch" || c === 406)) go("search");
    else used = false;
    if (used) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  },
  true
);

/* ========== more avatars: creators, extra genres, own photo ========== */
const CREATORS = ["Christopher Nolan", "Steven Spielberg", "Greta Gerwig", "James Cameron", "Hayao Miyazaki", "Quentin Tarantino", "Tim Burton", "Peter Jackson", "Denis Villeneuve", "Guillermo del Toro", "Martin Scorsese", "Jordan Peele", "James Gunn", "J.K. Rowling", "Stan Lee", "The Duffer Brothers", "Matt Duffer", "Ross Duffer", "Vince Gilligan", "Rebecca Sugar"];
const baseAvatars = showAvatars;
showAvatars = function () {
  baseAvatars();
  const end = wp().lastElementChild,
    kids = draft.kids;
  const row = (title, id) => {
    end.insertAdjacentHTML("beforebegin", `<h3>${title}</h3><div class="avr" id="${id}"></div>`);
    return who.querySelector("#" + id);
  };
  wp().querySelector("h2").insertAdjacentHTML("afterend", '<label class="wb up">Upload your photo<input id="up" type="file" accept="image/*" hidden></label>');
  const fill = (el, list) => el.insertAdjacentHTML("beforeend", list.filter(Boolean).map((p) => picBtn(IMG + "w342" + p)).join(""));
  if (!kids) {
    const el = row("Creators", "cr");
    CREATORS.forEach((n) =>
      tmdb("/search/person", { query: n, include_adult: false })
        .then((r) => fill(el, [r.results[0]?.profile_path]))
        .catch(() => {})
    );
  }
  const moreAv = [["Anime", "tv", { with_genres: 16, with_original_language: "ja" }], ["Animated films", "movie", { with_genres: 16 }], ["Kids shows", "tv", { with_genres: 10762 }]];
  if (!kids) moreAv.push(["Fantasy", "movie", { with_genres: 14 }], ["Sci-Fi", "movie", { with_genres: 878 }], ["Comedy", "movie", { with_genres: 35 }], ["Adventure", "movie", { with_genres: 12 }]);
  moreAv.forEach(([title, t, q], i) => {
    const el = row(title, "mo" + i);
    [1, 2].forEach((page) =>
      tmdb("/discover/" + t, { ...q, page, sort_by: "popularity.desc", include_adult: false, "vote_count.gte": 100 })
        .then((r) => fill(el, r.results.map((x) => x.poster_path)))
        .catch(() => {})
    );
  });
};
who.addEventListener("change", (e) => {
  const f = e.target.id === "up" && e.target.files[0];
  if (!f) return;
  const im = new Image(),
    u = URL.createObjectURL(f);
  im.onload = () => {
    const c = document.createElement("canvas"),
      d = Math.min(im.width, im.height);
    c.width = c.height = 220;
    c.getContext("2d").drawImage(im, (im.width - d) / 2, (im.height - d) / 2, d, d, 0, 0, 220, 220);
    URL.revokeObjectURL(u);
    draft.pic = c.toDataURL("image/jpeg", 0.85);
    showForm();
  };
  im.onerror = () => toast("Could not read that photo");
  im.src = u;
});
