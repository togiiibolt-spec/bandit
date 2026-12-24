/* Bandit — TMDB catalog, HD streaming. Hash-routed SPA. */

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const fmtTime = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};
const fmtRuntime = (min) => {
  if (!min) return "";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
};
const fmtSize = (bytes) => {
  const n = Number(bytes);
  if (!n) return "";
  const gb = n / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`;
};

/* ────────────────────────── storage ────────────────────────── */

const LS = {
  progress: "bd:progress",
  prefs: "bd:prefs",
  read(k, f) {
    try {
      return JSON.parse(localStorage.getItem(k)) ?? f;
    } catch {
      return f;
    }
  },
  write(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  },
};
const getProgress = () => LS.read(LS.progress, {});
function saveProgress(key, patch) {
  const all = getProgress();
  all[key] = { ...(all[key] || {}), ...patch, updated: Date.now() };
  const entries = Object.entries(all).sort((a, b) => b[1].updated - a[1].updated).slice(0, 60);
  LS.write(LS.progress, Object.fromEntries(entries));
}

/* my list */
const LS_LIST = "bandit:list";
const getList = () => LS.read(LS_LIST, []);
function inList(type, id) {
  return getList().some((m) => m.type === type && String(m.id) === String(id));
}
function toggleList(item) {
  let list = getList();
  const has = list.some((m) => m.type === item.type && String(m.id) === String(item.id));
  if (has) list = list.filter((m) => !(m.type === item.type && String(m.id) === String(item.id)));
  else list.unshift({ ...item, added: Date.now() });
  LS.write(LS_LIST, list.slice(0, 100));
  notify(has ? "Removed from My List" : "Added to My List");
  return !has;
}

/* embed paths: /movie/:id and /tv/:id/s/e (iframe friendly) */
function parseEmbedPath(pathname = location.pathname) {
  const p = String(pathname || "").replace(/\/+$/, "");
  let m = p.match(/^\/movie\/(\d+)$/);
  if (m) return { type: "movie", id: m[1], slug: `movie-${m[1]}`, se: 0, ep: 0 };
  m = p.match(/^\/tv\/(\d+)(?:\/(\d+))?(?:\/(\d+))?$/);
  if (m) return { type: "tv", id: m[1], slug: `tv-${m[1]}`, se: Number(m[2] || 1) || 1, ep: Number(m[3] || 1) || 1 };
  return null;
}
const EMBED = parseEmbedPath();
function embedUrlFor(ctx) {
  const base = location.origin;
  if (ctx.type === "tv") return `${base}/tv/${ctx.id}/${ctx.se}/${ctx.ep}`;
  return `${base}/movie/${ctx.id}`;
}
function goWatch(slug, se, ep, mb) {
  const [type, id] = splitSlug(slug);
  const params = new URLSearchParams({ se: String(se), ep: String(ep) });
  if (mb) params.set("mb", mb);
  if (EMBED && type && id) {
    const path = type === "tv" ? `/tv/${id}/${se || 1}/${ep || 1}` : `/movie/${id}`;
    const q = mb ? `?mb=${encodeURIComponent(mb)}` : "";
    history.replaceState(null, "", path + q);
    openPlayer(slug, params);
    return;
  }
  location.hash = `#/watch/${slug}?se=${se}&ep=${ep}${mb ? `&mb=${encodeURIComponent(mb)}` : ""}`;
}

/* ────────────────────────── API client ────────────────────────── */

async function api(path) {
  const API_BASE = String(window.__BANDIT_API_BASE__ || "").replace(/\/+$/, "");
  const res = await fetch(`${API_BASE}${path}`);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Bad response from ${path} (${res.status})`);
  }
  if (!res.ok) {
    const raw = String(data?.error || `Request failed (${res.status})`).replace(/movie\s*box/gi, "source");
    const err = new Error(raw);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const cache = { home: null, titles: new Map(), seasons: new Map(), genres: new Map(), logos: new Map() };

const getHome = () => (cache.home ||= api("/tmdb/home"));
async function getLogo(type, id) {
  const key = `${type}-${id}`;
  if (!cache.logos.has(key)) cache.logos.set(key, api(`/tmdb/logo/${type}/${id}`).then((d) => d.logo_url || null).catch(() => null));
  return cache.logos.get(key);
}
function logoTag(url, alt, cls = "title-logo") {
  if (!url) return "";
  return `<img class="${cls}" src="${esc(url)}" alt="${esc(alt || "")}" onerror="this.remove()" />`;
}
async function getTitle(type, id) {
  const key = `${type}-${id}`;
  if (!cache.titles.has(key)) cache.titles.set(key, api(`/tmdb/title/${type}/${id}`));
  return cache.titles.get(key);
}
async function getSeason(tvId, seasonNumber) {
  const key = `${tvId}-${seasonNumber}`;
  if (!cache.seasons.has(key)) cache.seasons.set(key, api(`/tmdb/season/${tvId}/${seasonNumber}`));
  return cache.seasons.get(key);
}
async function getGenres(type) {
  if (!cache.genres.has(type)) cache.genres.set(type, api(`/tmdb/genres?type=${type}`));
  return cache.genres.get(type);
}
const resolvePlay = (params) => api(`/tmdb/play?${new URLSearchParams(params).toString()}`);

/* ────────────────────────── shared UI ────────────────────────── */

const view = $("#view");
const topbar = $("#topbar");

/* ────────────────────────── TV / D-pad navigation ────────────────────────── */

const FOCUS_SEL = 'a[href],button:not([disabled]):not([hidden]),[tabindex="0"]:not([hidden]),select:not([hidden]),input[type="range"]:not([hidden])';

function visibleFocusables(root) {
  return [...root.querySelectorAll(FOCUS_SEL)].filter((el) => {
    if (el.closest("[hidden]") || el.closest(".ui.hide")) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
  });
}

function focusEl(el) {
  if (!el) return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
}

function spatialMove(key, root = document) {
  const dirs = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  const d = dirs[key];
  if (!d) return false;
  const list = visibleFocusables(root);
  if (!list.length) return false;
  const cur = document.activeElement;
  if (!cur || !list.includes(cur)) {
    const start = list.find((el) => el.matches(".tab.on")) || list[0];
    focusEl(start);
    return true;
  }
  const cr = cur.getBoundingClientRect();
  const cx = cr.left + cr.width / 2;
  const cy = cr.top + cr.height / 2;
  const [dxDir, dyDir] = d;
  let best = null;
  let bestScore = Infinity;
  for (const el of list) {
    if (el === cur) continue;
    const r = el.getBoundingClientRect();
    const dx = r.left + r.width / 2 - cx;
    const dy = r.top + r.height / 2 - cy;
    let primary, perp;
    if (dxDir) {
      if (dx * dxDir <= 6) continue;
      const overlap = Math.min(cr.bottom, r.bottom) - Math.max(cr.top, r.top);
      if (overlap < -Math.min(cr.height, r.height) * 0.3 && Math.abs(dy) > Math.min(cr.height, r.height) * 0.9) continue;
      primary = Math.abs(dx);
      perp = Math.abs(dy);
    } else {
      if (dy * dyDir <= 6) continue;
      const overlap = Math.min(cr.right, r.right) - Math.max(cr.left, r.left);
      if (overlap < -Math.min(cr.width, r.width) * 0.3 && Math.abs(dx) > Math.min(cr.width, r.width) * 0.9) continue;
      primary = Math.abs(dy);
      perp = Math.abs(dx);
    }
    const score = primary + perp * 2.4;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }
  if (!best) return false;
  focusEl(best);
  return true;
}

let tvNavUsed = false;

function imgTag(url, alt, cls = "", eager = false) {
  if (!url) return "";
  const direct = esc(url);
  const apiBase = String(window.__BANDIT_API_BASE__ || "").replace(/\/+$/, "");
  const proxied = esc(`${apiBase}/api/img?u=${encodeURIComponent(url)}`);
  const loading = eager ? `loading="eager" fetchpriority="high"` : `loading="lazy"`;
  return `<img class="${cls}" ${loading} src="${direct}" alt="${esc(alt || "")}"
    onerror="this.onerror=null;this.src='${proxied}'" />`;
}

function posterHtml(movie) {
  if (movie.poster_url) return imgTag(movie.poster_url, movie.name, "");
  return `<div class="ph">${esc((movie.name || "?").slice(0, 1).toUpperCase())}</div>`;
}

function progressFor(movie) {
  const all = getProgress();
  const hit = Object.values(all).find((p) => p.type === movie.type && String(p.id) === String(movie.id));
  if (!hit || !hit.duration) return 0;
  return Math.min(100, (hit.time / hit.duration) * 100);
}

function card(movie) {
  const pct = progressFor(movie);
  return `<a class="card" href="#/title/${esc(movie.slug || `${movie.type}-${movie.id}`)}" title="${esc(movie.name)}">
    <div class="card-poster">
      ${posterHtml(movie)}
      ${movie.year ? `<span class="card-badge">${esc(movie.year)}</span>` : ""}
      ${pct > 2 ? `<span class="card-progress"><i style="width:${pct}%"></i></span>` : ""}
    </div>
    <span class="card-meta">
      <span class="card-name">${esc(movie.name)}</span>
      ${movie.rating ? `<span class="card-rate">★ ${esc(movie.rating)}</span>` : ""}
    </span>
  </a>`;
}

function browseTypeFor(section) {
  const s = section.toLowerCase();
  if (s.includes("series") || s.includes("tv")) return "tv";
  if (s.includes("anime")) return "anime";
  return "movie";
}

function rowHtml(row) {
  if (!row.movies?.length) return "";
  const more = row.more || `#/browse/${browseTypeFor(row.section)}`;
  return `<section class="row">
    <div class="row-head">
      <h2 class="row-title">${esc(row.section)}</h2>
      <a class="row-more" href="${more}">See all →</a>
    </div>
    <div class="row-strip">${row.movies.slice(0, 24).map(card).join("")}</div>
  </section>`;
}

function skeletons(n = 8) {
  return `<div class="sk-row">${Array.from({ length: n }, () => `<div class="skeleton"></div>`).join("")}</div>`;
}

let siteToastTimer;
function notify(msg) {
  let el = $("#siteToast");
  if (!el) {
    el = document.createElement("div");
    el.id = "siteToast";
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.display = "block";
  clearTimeout(siteToastTimer);
  siteToastTimer = setTimeout(() => (el.style.display = "none"), 2800);
}

function wireListButtons(root = document) {
  root.querySelectorAll("[data-mylist]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const d = btn.dataset;
      const on = toggleList({
        type: d.type,
        id: d.id,
        slug: d.slug,
        name: d.name,
        poster_url: d.poster || null,
        year: d.year || null,
        rating: d.rating || null,
      });
      btn.classList.toggle("on", on);
      btn.textContent = on ? "✓ In My List" : "+ My List";
    });
  });
}

function setActiveNav(name) {
  document.querySelectorAll("#nav a, #side a[data-nav]").forEach((a) => a.classList.toggle("on", a.dataset.nav === name));
  document.querySelectorAll("#side a[data-side]").forEach((a) => a.classList.toggle("on", a.dataset.side === name));
}

/* ────────────────────────── display mode: standard / TV ────────────────────────── */

const LS_DISPLAY = "bandit:display";
const deviceBtns = [...document.querySelectorAll("#deviceSwitch .dev-btn")];
const isSmartTvUa = () =>
  /SMART-TV|SmartTV|Tizen|Web0S|WebOS|AppleTV|CrKey|HbbTV|Android TV|BRAVIA/i.test(navigator.userAgent || "");

function setDisplayMode(mode, { persist = true, focus = true } = {}) {
  const tv = mode === "tv";
  document.body.classList.toggle("tv", tv);
  if (!tv) closeTvSearch(false);
  deviceBtns.forEach((b) => {
    const on = b.dataset.mode === (tv ? "tv" : "pc");
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
  });
  if (persist) LS.write(LS_DISPLAY, tv ? "tv" : "pc");
  if (tv && focus && !P.open) {
    const target =
      document.querySelector("#view .hero .btn-primary") ||
      document.querySelector("#view .d-actions .btn-primary") ||
      document.querySelector("#view .hero .card, #view .card") ||
      document.querySelector("#side a.on") ||
      document.querySelector("#side a");
    if (target) focusEl(target);
  }
}

function surpriseMe() {
  getHome()
    .then((home) => {
      const pool = [];
      (home.sections || []).forEach((s) => (s.movies || []).forEach((m) => m?.slug && pool.push(m)));
      (home.hero || []).forEach((m) => m?.slug && pool.push(m));
      const uniq = [...new Map(pool.map((m) => [m.slug, m])).values()];
      if (!uniq.length) throw new Error("empty");
      const pick = uniq[Math.floor(Math.random() * uniq.length)];
      location.hash = `#/title/${pick.slug}`;
    })
    .catch(() => {
      location.hash = "#/browse/movie";
    });
}

function remoteAct(act) {
  if (P.open) {
    if (act === "OK" && ctxOpen()) {
      const a = document.activeElement;
      if (a && P.ctxCard.contains(a)) a.click();
      return;
    }
    const keyMap = { U: "ArrowUp", D: "ArrowDown", L: "ArrowLeft", R: "ArrowRight", BK: "Escape" };
    let key = keyMap[act];
    if (act === "OK") {
      const a = document.activeElement;
      const inUi = a && a !== P.el && P.ui.contains(a);
      const openPop = POPS.map(popEl).find((el) => el.classList.contains("on"));
      key = P.empty.classList.contains("on") || openPop || inUi || document.body.classList.contains("tv") ? "Enter" : " ";
    }
    if (!key) return;
    document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    return;
  }
  if (act === "U" || act === "D" || act === "L" || act === "R") {
    spatialMove({ U: "ArrowUp", D: "ArrowDown", L: "ArrowLeft", R: "ArrowRight" }[act], tvSearchOpen ? tvSearchEl : document);
    tvNavUsed = true;
  } else if (act === "OK") {
    const el = document.activeElement;
    if (el && el !== document.body && typeof el.click === "function") el.click();
  } else if (act === "BK") {
    if (tvSearchOpen) closeTvSearch();
    else if (location.hash && location.hash !== "#/" && location.hash !== "#") history.back();
  }
}

/* ────────────────────────── TV search overlay (remote + on-screen keyboard) ────────────────────────── */

const tvSearchEl = $("#tvSearch");
const tvSearchInput = $("#tvSearchInput");
const tvKbEl = $("#tvKb");
const tvResultsEl = $("#tvResults");
const TV_KB_ROWS = [
  ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
  ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
  ["A", "S", "D", "F", "G", "H", "J", "K", "L", "⌫"],
  ["Z", "X", "C", "V", "B", "N", "M", "Space", "Clear", "Go"],
];
let tvSearchOpen = false;
let tvSearchTimer = 0;
let tvSearchSeq = 0;

function buildTvKeyboard() {
  if (!tvKbEl || tvKbEl.childElementCount) return;
  tvKbEl.innerHTML = TV_KB_ROWS.map(
    (row) => `<div class="tvs-kb-row">${row
      .map((k) => {
        const special = k.length > 1;
        return `<button type="button" class="tvs-key${special ? " wide" : ""}" data-key="${esc(k)}" aria-label="${k === "⌫" ? "Backspace" : esc(k)}">${esc(k)}</button>`;
      })
      .join("")}</div>`
  ).join("");
  tvKbEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".tvs-key");
    if (!btn) return;
    pressTvKey(btn.dataset.key);
  });
}

function pressTvKey(k) {
  if (!tvSearchInput) return;
  const cur = tvSearchInput.value;
  if (k === "⌫") tvSearchInput.value = cur.slice(0, -1);
  else if (k === "Space") tvSearchInput.value = `${cur} `;
  else if (k === "Clear") tvSearchInput.value = "";
  else if (k === "Go") {
    runTvSearch(true);
    return;
  } else tvSearchInput.value = cur + k;
  runTvSearch();
}

function renderTvResults(list, q) {
  if (!tvResultsEl) return;
  if (!q) {
    tvResultsEl.innerHTML = `<p class="tvs-hint">Use the keyboard or your remote's typing pad to find a title.</p>`;
    return;
  }
  if (!list.length) {
    tvResultsEl.innerHTML = `<p class="tvs-hint">Nothing matched “${esc(q)}”. Try another title.</p>`;
    return;
  }
  tvResultsEl.innerHTML = `<div class="grid">${list.map(card).join("")}</div>`;
}

function renderTvHint() {
  renderTvResults([], "");
}

async function runTvSearch(immediate = false) {
  clearTimeout(tvSearchTimer);
  const run = async () => {
    const q = tvSearchInput.value.trim();
    const seq = ++tvSearchSeq;
    if (!q) {
      renderTvHint();
      return;
    }
    try {
      const data = await api(`/tmdb/search?q=${encodeURIComponent(q)}`);
      if (seq !== tvSearchSeq || !tvSearchOpen) return;
      renderTvResults(data.movies || [], q);
      if (immediate) {
        const first = tvResultsEl.querySelector(".card");
        if (first) focusEl(first);
      }
    } catch (err) {
      if (seq !== tvSearchSeq || !tvSearchOpen) return;
      tvResultsEl.innerHTML = `<p class="tvs-hint">Search failed: ${esc(err.message || "try again")}</p>`;
    }
  };
  if (immediate) return run();
  tvSearchTimer = setTimeout(run, 320);
}

function openTvSearch(prefill) {
  if (!tvSearchEl) return;
  buildTvKeyboard();
  tvSearchOpen = true;
  tvSearchEl.classList.add("on");
  tvSearchEl.setAttribute("aria-hidden", "false");
  if (typeof prefill === "string") tvSearchInput.value = prefill;
  else tvSearchInput.value = "";
  tvSearchSeq++;
  renderTvHint();
  tvSearchInput.focus({ preventScroll: true });
  if (tvSearchInput.value.trim()) runTvSearch();
}

function closeTvSearch(refocus = true) {
  if (!tvSearchOpen) return;
  tvSearchOpen = false;
  clearTimeout(tvSearchTimer);
  tvSearchSeq++;
  tvSearchEl.classList.remove("on");
  tvSearchEl.setAttribute("aria-hidden", "true");
  if (refocus) {
    const back = $("#sideSearch") || $("#side a");
    if (back) focusEl(back);
  }
}

if (tvSearchEl) {
  tvSearchInput.addEventListener("input", () => runTvSearch());
  tvSearchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runTvSearch(true);
    }
  });
  tvResultsEl.addEventListener("click", (e) => {
    if (e.target.closest("a.card")) closeTvSearch(false);
  });
  $("#tvSearchClose")?.addEventListener("click", () => closeTvSearch());
  tvSearchEl.addEventListener("keydown", (e) => {
    if (!tvSearchOpen) return;
    const onInput = e.target === tvSearchInput;
    if (onInput && (e.key === "ArrowDown" || e.key === "ArrowRight")) {
      const first = tvKbEl.querySelector(".tvs-key");
      if (first) {
        e.preventDefault();
        e.stopPropagation();
        focusEl(first);
      }
    } else if (onInput && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeTvSearch();
    } else if (!onInput && e.key === "Backspace" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      pressTvKey("⌫");
    } else if (!onInput && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      pressTvKey(e.key === " " ? "Space" : e.key.toUpperCase());
    }
  });
}

function setupBanner(err) {
  return `<div class="empty">
    <b style="color:#fff;display:block;margin-bottom:8px;font-size:17px">TMDB isn't configured</b>
    Add <code>TMDB_API_KEY</code> (v3 key) or <code>TMDB_ACCESS_TOKEN</code> (v4 bearer) to the project's
    environment variables and redeploy. ${err?.message ? `<br><br><small>${esc(err.message)}</small>` : ""}
  </div>`;
}

/* ────────────────────────── route: home ────────────────────────── */

const HOME_ROWS = [
  { title: "Popular movies", url: "/tmdb/browse?type=movie&sort=popularity" },
  { title: "Popular series", url: "/tmdb/browse?type=tv&sort=popularity" },
  { title: "Anime", url: "/tmdb/browse?type=anime&sort=popularity" },
  { title: "Top rated movies", url: "/tmdb/browse?type=movie&sort=rating" },
  { title: "Top rated series", url: "/tmdb/browse?type=tv&sort=rating" },
  { title: "New releases", url: "/tmdb/browse?type=movie&sort=newest" },
  { title: "New series", url: "/tmdb/browse?type=tv&sort=newest" },
];

async function renderHome() {
  document.title = "Bandit — Movies & Series";
  setActiveNav("home");
  view.innerHTML = `<div class="hero"><div class="skeleton" style="position:absolute;inset:0;border-radius:0"></div></div>${skeletons()}${skeletons()}`;

  const cont = Object.entries(getProgress())
    .sort((a, b) => b[1].updated - a[1].updated)
    .filter(([, p]) => p.time > 10 && (!p.duration || p.time < p.duration - 20))
    .slice(0, 14);

  let trending;
  try {
    trending = await api("/tmdb/trending");
  } catch (err) {
    view.innerHTML = err.status === 503 ? setupBanner(err) : `<div class="empty">Couldn't load the catalog: ${esc(err.message)}</div>`;
    return;
  }

  const pool = (trending.movies || []).filter((m) => m.backdrop_url || m.poster_url);
  const hero = pool[Math.floor(Math.random() * pool.length)];
  const heroLogo = hero ? await getLogo(hero.type, hero.id) : null;

  let html = "";
  if (hero) {
    const resume = cont.find(([, p]) => p.type === hero.type && String(p.id) === String(hero.id));
    const href = `#/watch/${hero.slug}?se=${hero.type === "tv" ? 1 : 0}&ep=${hero.type === "tv" ? 1 : 0}`;
    const saved = inList(hero.type, hero.id);
    html += `<section class="hero">
      <div class="hero-bg">${imgTag(hero.backdrop_url || hero.poster_url, hero.name, "", true)}</div>
      <div class="hero-body">
        <span class="hero-badge">Bandit Original · ${hero.type === "tv" ? "Series" : "Film"}</span>
        <div class="top tv-only"><b>TOP 10</b>#1 in ${hero.type === "tv" ? "TV Shows" : "Movies"} Today</div>
        ${heroLogo ? logoTag(heroLogo, hero.name, "hero-logo") : `<h1 class="hero-title">${esc(hero.name)}</h1>`}
        <div class="meta">
          ${hero.rating ? `<b>★ ${esc(hero.rating)} match</b>` : `<b>HD</b>`}
          ${hero.year ? `<span>${esc(hero.year)}</span>` : ""}
          <i>${hero.type === "tv" ? "TV" : "PG"}</i>
          <span>${hero.type === "tv" ? "Series" : "Movie"}</span>
        </div>
        ${hero.overview ? `<p class="hero-desc">${esc(hero.overview)}</p>` : ""}
        <div class="hero-actions">
          <a class="btn btn-primary" href="${href}">▶ ${resume ? "Resume" : "Play"}</a>
          <a class="btn btn-ghost" href="#/title/${esc(hero.slug)}">More info</a>
          <button class="btn btn-ghost ${saved ? "on" : ""}" data-mylist data-type="${esc(hero.type)}" data-id="${esc(hero.id)}" data-slug="${esc(hero.slug)}" data-name="${esc(hero.name)}" data-poster="${esc(hero.poster_url || "")}" data-year="${esc(hero.year || "")}" data-rating="${esc(hero.rating || "")}">${saved ? "✓ In My List" : "+ My List"}</button>
        </div>
      </div>
      <span class="rbox tv-only">${hero.rating ? `★ ${esc(hero.rating)}` : hero.type === "tv" ? "TV" : "HD"}</span>
    </section>`;
  }

  view.innerHTML =
    html +
    `<div id="rows">
      ${cont.length ? `<section class="row">
        <div class="row-head"><h2 class="row-title">Continue watching</h2></div>
        <div class="row-strip">${cont
          .map(([, p]) => {
            const pct = p.duration ? Math.min(100, (p.time / p.duration) * 100) : 0;
            return `<a class="card" href="#/watch/${p.type}-${p.id}?se=${p.se}&ep=${p.ep}" title="${esc(p.title || "")}">
              <div class="card-poster">${p.poster ? imgTag(p.poster, p.title) : `<div class="ph">${esc((p.title || "?").slice(0, 1))}</div>`}
              <span class="card-progress"><i style="width:${pct}%"></i></span></div>
              <span class="card-meta"><span class="card-name">${esc(p.title || "")}</span></span>
            </a>`;
          })
          .join("")}</div>
      </section>` : ""}
      ${rowHtml({ section: "Trending this week", movies: trending.movies || [], more: "#/browse/movie?sort=popularity" })}
      ${HOME_ROWS.map(
        (r, i) =>
          `<section class="row" data-slot="${i}"><div class="row-head"><h2 class="row-title">${esc(r.title)}</h2></div>${skeletons(8)}</section>`
      ).join("")}
    </div>`;

  wireListButtons(view);
  const host = $("#rows");
  HOME_ROWS.forEach(async (row, i) => {
    const slot = host.querySelector(`[data-slot="${i}"]`);
    try {
      const data = await api(row.url);
      if (!slot || !data.movies?.length) return slot?.remove();
      slot.outerHTML = rowHtml({ section: row.title, movies: data.movies.slice(0, 24), more: `#/browse/${row.url.includes("type=anime") ? "anime" : row.url.includes("type=tv") ? "tv" : "movie"}` });
    } catch {
      slot?.remove();
    }
  });
}

/* ────────────────────────── route: browse ────────────────────────── */

const BROWSE_META = {
  movie: { title: "Movies", nav: "movies", tmdb: "movie" },
  tv: { title: "Series", nav: "series", tmdb: "tv" },
  anime: { title: "Anime", nav: "anime", tmdb: "tv" },
};

async function renderBrowse(type, params) {
  const meta = BROWSE_META[type] || BROWSE_META.movie;
  document.title = `${meta.title} — Bandit`;
  setActiveNav(meta.nav);

  const genre = params.get("genre") || "";
  const sort = params.get("sort") || "popularity";

  view.innerHTML = `<div class="page-head"><h1>${meta.title}</h1><p>Loading…</p></div>${skeletons(10)}`;
  let genres = [];
  try {
    genres = (await getGenres(meta.tmdb)).genres;
  } catch {}

  const controls = `
    <div class="filters">
      <select class="select" id="genreSelect">
        <option value="">All genres</option>
        ${genres.map((g) => `<option value="${g.id}" ${String(g.id) === genre ? "selected" : ""}>${esc(g.name)}</option>`).join("")}
      </select>
      <select class="select" id="sortSelect">
        <option value="popularity" ${sort === "popularity" ? "selected" : ""}>Most popular</option>
        <option value="rating" ${sort === "rating" ? "selected" : ""}>Top rated</option>
        <option value="newest" ${sort === "newest" ? "selected" : ""}>Newest</option>
      </select>
    </div>`;

  let page = 1;
  let totalPages = 1;

  const load = async (target) => {
    const q = new URLSearchParams({ type, page: String(target), sort });
    if (genre) q.set("genre", genre);
    const data = await api(`/tmdb/browse?${q}`);
    totalPages = data.total_pages;
    return data.movies;
  };

  const grid = document.createElement("div");
  grid.className = "grid";

  try {
    const first = await load(1);
    grid.innerHTML = first.map(card).join("");
    view.innerHTML = `<div class="page-head"><h1>${meta.title}</h1><p>${first.length ? "Browse the full catalog" : "Nothing found"}</p>${controls}</div>`;
    view.appendChild(grid);
    const more = document.createElement("div");
    more.className = "more-wrap";
    more.innerHTML = `<button class="btn btn-ghost" id="loadMore">Load more</button>`;
    view.appendChild(more);

    $("#loadMore").addEventListener("click", async () => {
      if (page >= totalPages) return;
      const btn = $("#loadMore");
      btn.textContent = "Loading…";
      try {
        page += 1;
        const next = await load(page);
        grid.insertAdjacentHTML("beforeend", next.map(card).join(""));
        btn.textContent = page >= totalPages ? "That's everything" : "Load more";
        btn.disabled = page >= totalPages;
      } catch (err) {
        btn.textContent = "Retry";
        notify(err.message);
      }
    });
    if (page >= totalPages) $("#loadMore").disabled = true;

    $("#genreSelect").addEventListener("change", (e) => {
      const g = e.target.value;
      location.hash = `#/browse/${type}?${new URLSearchParams({ ...(g ? { genre: g } : {}), sort }).toString()}`;
    });
    $("#sortSelect").addEventListener("change", (e) => {
      location.hash = `#/browse/${type}?${new URLSearchParams({ ...(genre ? { genre } : {}), sort: e.target.value }).toString()}`;
    });
  } catch (err) {
    view.innerHTML = err.status === 503 ? setupBanner(err) : `<div class="empty">Couldn't load ${meta.title.toLowerCase()}: ${esc(err.message)}</div>`;
  }
}

/* ────────────────────────── route: search ────────────────────────── */

async function renderSearch(q) {
  document.title = `Search: ${q} — Bandit`;
  setActiveNav("search");
  view.innerHTML = `<div class="page-head"><h1>Search</h1><p>Looking for “${esc(q)}”…</p></div>`;
  try {
    const data = await api(`/tmdb/search?q=${encodeURIComponent(q)}`);
    view.innerHTML = `<div class="page-head"><h1>Results for “${esc(q)}”</h1><p>${data.count} title${data.count === 1 ? "" : "s"}</p></div>
      <div class="grid">${data.movies.map(card).join("")}</div>`;
    if (!data.count) view.insertAdjacentHTML("beforeend", `<div class="empty">Nothing matched that search.</div>`);
  } catch (err) {
    view.innerHTML = err.status === 503 ? setupBanner(err) : `<div class="empty">Search failed: ${esc(err.message)}</div>`;
  }
}

/* ────────────────────────── route: title ────────────────────────── */

async function renderTitle(slug) {
  const [type, id] = splitSlug(slug);
  if (!type || !id) {
    location.hash = "#/";
    return;
  }
  setActiveNav("");
  view.innerHTML = `<div class="page-head"><p>Loading…</p></div>`;

  let info;
  try {
    info = await getTitle(type, id);
  } catch (err) {
    view.innerHTML = err.status === 503 ? setupBanner(err) : `<div class="empty">${esc(err.message)}</div>`;
    return;
  }

  document.title = `${info.name} — Bandit`;

  const isSeries = type === "tv";
  const progress = getProgress();
  const resume = Object.values(progress)
    .filter((p) => p.type === type && String(p.id) === String(id) && p.time > 10)
    .sort((a, b) => b.updated - a.updated)[0];

  const firstSeason = info.seasons?.find((s) => s.season > 0)?.season || 1;
  const se = resume ? resume.se : isSeries ? firstSeason : 0;
  const ep = resume ? resume.ep : isSeries ? 1 : 0;
  const watchHref = `#/watch/${slug}?se=${se}&ep=${ep}`;
  const saved = inList(type, id);
  const embedSrc = isSeries ? `${location.origin}/tv/${id}/${se}/${ep}` : `${location.origin}/movie/${id}`;
  const seasonCount = info.number_of_seasons || info.seasons.length;

  view.innerHTML = `
    <a class="back" href="#/">← Back</a>
    <section class="dhero">
      <div class="bg">${imgTag(info.backdrop_url || info.poster_url, "", "", true)}</div>
      <div class="in">
        <span class="tag">${isSeries ? "Series" : "Movie"}${info.genres?.length ? ` · ${esc(info.genres.slice(0, 2).join(" / "))}` : ""}</span>
        <div class="top tv-only"><b>TOP 10</b>#1 in ${isSeries ? "TV Shows" : "Movies"} Today</div>
        ${info.logo_url ? logoTag(info.logo_url, info.name, "d-logo") : `<h1>${esc(info.name)}</h1>`}
        <div class="d-meta">
          ${info.rating ? `<span class="rate">★ ${esc(info.rating)}</span>` : ""}
          ${info.year ? `<span>${esc(info.year)}</span>` : ""}
          <i>${isSeries ? "TV" : "Film"}</i>
          ${!isSeries && info.runtime ? `<span>${fmtRuntime(info.runtime)}</span>` : ""}
          ${isSeries ? `<span>${seasonCount} season${seasonCount === 1 ? "" : "s"}</span>` : ""}
          ${info.genres?.slice(0, 3).map((g) => `<span>${esc(g)}</span>`).join("") || ""}
        </div>
        ${info.overview ? `<p class="d-desc">${esc(info.overview)}</p>` : ""}
        <div class="d-actions">
          <a class="btn btn-primary" href="${watchHref}" id="playBtn">▶ ${resume ? (isSeries ? `Resume S${se}E${ep}` : "Resume") : "Play"}</a>
          <button class="btn btn-ghost ${saved ? "on" : ""}" data-mylist data-type="${esc(type)}" data-id="${esc(id)}" data-slug="${esc(slug)}" data-name="${esc(info.name)}" data-poster="${esc(info.poster_url || "")}" data-year="${esc(info.year || "")}" data-rating="${esc(info.rating || "")}">${saved ? "✓ In My List" : "+ My List"}</button>
          <button class="btn btn-ghost" id="embedBtn" title="Copy iframe embed code">Embed</button>
          ${info.trailer_url ? `<a class="btn btn-ghost" target="_blank" rel="noreferrer" href="${esc(info.trailer_url)}">Trailer</a>` : ""}
          <span id="availChip">checking availability…</span>
        </div>
      </div>
      <span class="rbox tv-only">${info.rating ? `★ ${esc(info.rating)}` : isSeries ? "TV" : "HD"}</span>
    </section>
    <div class="d-body">
      <div>
        ${info.tagline ? `<p style="color:var(--gold);font-weight:600;margin-bottom:8px">“${esc(info.tagline)}”</p>` : ""}
        <p>${esc(info.overview || "No description available yet.")}</p>
      </div>
      <div class="d-side">
        ${info.cast?.length ? `<div><b>Cast:</b> ${esc(info.cast.slice(0, 8).map((c) => c.name).join(", "))}</div>` : ""}
        ${info.genres?.length ? `<div><b>Genre:</b> ${esc(info.genres.join(", "))}</div>` : ""}
        ${info.year ? `<div><b>Released:</b> ${esc(info.year)}</div>` : ""}
        ${info.status ? `<div><b>Status:</b> ${esc(info.status)}</div>` : ""}
        ${isSeries ? `<div><b>Seasons:</b> ${seasonCount}${info.number_of_episodes ? ` · ${info.number_of_episodes} episodes` : ""}</div>` : info.runtime ? `<div><b>Runtime:</b> ${fmtRuntime(info.runtime)}</div>` : ""}
      </div>
    </div>
    ${
      isSeries
        ? `<section class="seasons">
            <div class="seasons-head">
              <h2>Episodes</h2>
              <select class="select" id="seasonSelect" aria-label="Season">
                ${info.seasons.map((s) => `<option value="${s.season}" ${s.season === se ? "selected" : ""}>${esc(s.name || `Season ${s.season}`)} · ${s.episode_count} eps</option>`).join("")}
              </select>
            </div>
            <div class="episodes" id="episodesList"><div class="skeleton" style="width:100%;aspect-ratio:auto;height:80px;border-radius:10px"></div></div>
          </section>`
        : ""
    }
    ${info.recommendations?.length ? `<section class="row"><div class="row-head"><h2 class="row-title">More like this</h2></div>
        <div class="row-strip">${info.recommendations.map(card).join("")}</div></section>` : ""}
  `;
  wireListButtons(view);
  $("#embedBtn")?.addEventListener("click", async () => {
    const code = `<iframe src="${embedSrc}" width="100%" height="100%" frameborder="0" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`;
    try {
      await navigator.clipboard.writeText(code);
      notify("Embed code copied");
    } catch {
      notify(embedSrc);
    }
  });

  // lazy availability check
  const checkParams = { type, id, se: String(isSeries ? se : 0), ep: String(isSeries ? ep : 0), title: info.name, year: info.year || "", alt: info.original_name || "" };
  if (info.imdb_id) checkParams.imdb = info.imdb_id;
  resolvePlay(checkParams)
    .then((p) => {
      const chip = $("#availChip");
      if (!chip) return;
      if (p.available) {
        chip.textContent = `✓ ${p.match.name}`;
        chip.title = `Match ${Math.round((p.match.score || 0) * 100)}%`;
      } else {
        chip.textContent = "Not matched automatically";
        chip.style.borderColor = "rgba(242,182,50,.45)";
        const btn = $("#playBtn");
        if (btn) {
          btn.textContent = "▶ Pick a source";
          btn.classList.remove("btn-primary");
          btn.classList.add("btn-ghost");
        }
      }
    })
    .catch(() => {
      const chip = $("#availChip");
      if (chip) chip.textContent = "";
    });

  if (isSeries) {
    const list = $("#episodesList");
    const select = $("#seasonSelect");
    const draw = async (seasonNumber) => {
      list.innerHTML = `<div class="skeleton" style="width:100%;aspect-ratio:auto;height:80px;border-radius:10px"></div>`;
      try {
        const data = await getSeason(id, seasonNumber);
        list.innerHTML = data.episodes
          .map((e) => {
            const key = `${type}-${id}:${e.se}:${e.ep}`;
            const p = progress[key];
            const meta = [e.runtime ? `${e.runtime}m` : "", e.air_date ? String(e.air_date).slice(0, 10) : ""].filter(Boolean).join(" · ");
            return `<a class="ep ${p?.time > 10 ? "watched" : ""}" href="#/watch/${slug}?se=${e.se}&ep=${e.ep}" title="${esc(e.name || "")}">
              <span class="ep-n">${e.ep}</span>
              <span class="ep-thumb">${e.still_url ? `<img loading="lazy" src="${esc(e.still_url)}" alt="" onerror="this.remove()" />` : ""}</span>
              <span class="ep-info">
                <b>${esc(e.name || `Episode ${e.ep}`)}</b>
                ${meta ? `<small>${esc(meta)}</small>` : ""}
                ${e.overview ? `<p>${esc(e.overview)}</p>` : ""}
              </span>
            </a>`;
          })
          .join("");
      } catch (err) {
        list.innerHTML = `<div class="empty" style="padding:20px">${esc(err.message)}</div>`;
      }
    };
    draw(Number(select.value));
    select.addEventListener("change", () => draw(Number(select.value)));
  }
}

async function renderMyList() {
  document.title = "My List — Bandit";
  setActiveNav("mylist");
  const items = getList();
  view.innerHTML = `<div class="page-head"><h1>My List</h1><p>${items.length ? `${items.length} saved title${items.length === 1 ? "" : "s"}` : "Nothing saved yet"}</p></div>`;
  if (!items.length) {
    view.insertAdjacentHTML("beforeend", `<div class="empty">Your list is empty. Open any title and choose <b>+ My List</b> to save it here.</div>`);
    return;
  }
  const grid = document.createElement("div");
  grid.className = "grid";
  grid.innerHTML = items.map((m) => card({ type: m.type, id: m.id, slug: m.slug || `${m.type}-${m.id}`, name: m.name, poster_url: m.poster_url, year: m.year, rating: m.rating })).join("");
  view.appendChild(grid);
}

function splitSlug(slug) {
  const m = String(slug || "").match(/^(movie|tv)-(\d+)$/);
  return m ? [m[1], m[2]] : [null, null];
}

/* ══════════════════════════════════════════════════════════════
   PLAYER — Harbor-style controls, HD streams
   ══════════════════════════════════════════════════════════════ */

const ICON = {
  play: '<svg viewBox="0 0 24 24"><path class="f" d="M6 4l14 8-14 8z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path class="f" d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>',
  vol: '<svg viewBox="0 0 24 24"><path class="f" d="M3 9h4l5-4v14l-5-4H3z"/><path d="M16 8a5 5 0 0 1 0 8M19 5a9 9 0 0 1 0 14"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path class="f" d="M3 9h4l5-4v14l-5-4H3z"/><path d="M16 9l5 6M21 9l-5 6"/></svg>',
};

/* video lives in a closed shadow root: inspecting the player only shows <bandit-player> */
const stageEl = $("#stage");
const stageRoot = stageEl.attachShadow({ mode: "closed" });
stageRoot.innerHTML = `<style>video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;display:block}</style><slot></slot><video playsinline preload="metadata"></video>`;
const hiddenVideo = stageRoot.querySelector("video");

const P = {
  el: $("#player"),
  v: hiddenVideo,
  ui: $("#ui"),
  empty: $("#empty"),
  msg: $("#emptyMsg"),
  extra: $("#emptyExtra"),
  spinner: $("#spinner"),
  titleEl: $("#title"),
  subEl: $("#sub"),
  ptoast: $("#toast"),
  bar: $("#bar"),
  fill: $("#fill"),
  time: $("#time"),
  playBtn: $("#play"),
  rw: $("#rw"),
  fw: $("#fw"),
  mute: $("#mute"),
  volR: $("#volR"),
  nextBtn: $("#nextBtn"),
  epsBtn: $("#epsBtn"),
  trkBtn: $("#trkBtn"),
  spdBtn: $("#spdBtn"),
  fsBtn: $("#fsBtn"),
  nextPop: $("#next"),
  nextIn: $("#nextIn"),
  nextTxt: $("#nextTxt"),
  epsPop: $("#eps"),
  epsTitle: $("#epsTitle"),
  epsList: $("#epsList"),
  epsClose: $("#epsClose"),
  epsSeasons: $("#epsSeasons"),
  pauseInfo: $("#pauseInfo"),
  pauseTitle: $("#pauseTitle"),
  pauseMeta: $("#pauseMeta"),
  pauseDesc: $("#pauseDesc"),
  trkPop: $("#tracks"),
  qualityList: $("#qualityList"),
  audioList: $("#audioList"),
  subList: $("#subList"),
  speedPop: $("#speed"),
  speedR: $("#speedR"),
  speedV: $("#speedV"),
  matchBtn: $("#matchBtn"),
  backBtn: $("#back"),
  ctxSheet: $("#ctxSheet"),
  ctxCard: $("#ctxCard"),
  embed: !!EMBED,
  open: false,
  ctx: null,
  sources: [],
  subtitles: [],
  audioTracks: [],
  matches: [],
  seasonEps: null,
  quality: "auto",
  audioId: "orig",
  subCode: "off",
  speed: 1,
  hideTimer: null,
  saveTimer: null,
  toastTimer: null,
  activeSubUrl: null,
  epoch: 0,
};

const watchSrc = (id, slug, se, ep, resolution) => {
  const streamBase = String(
    window.__BANDIT_STREAM_BASE__ || "https://bandit-edge.vercel.app"
  ).replace(/\/+$/, "");
  const q = new URLSearchParams({
    subject_id: String(id),
    detail_path: slug,
    se: String(se),
    ep: String(ep),
  });
  if (resolution && resolution !== "auto") q.set("resolution", String(resolution));
  return `${streamBase}/api/watch?${q.toString()}`;
};
const streamApi = (id, slug, se, ep) => {
  const apiBase = String(window.__BANDIT_API_BASE__ || "").replace(/\/+$/, "");
  return `${apiBase}/api/stream/${encodeURIComponent(id)}?detail_path=${encodeURIComponent(slug)}&se=${se}&ep=${ep}`;
};

function pToast(msg) {
  P.ptoast.textContent = msg;
  P.ptoast.style.display = "block";
  clearTimeout(P.toastTimer);
  P.toastTimer = setTimeout(() => (P.ptoast.style.display = "none"), 2000);
}

function setPlayIcon() {
  P.playBtn.innerHTML = P.v.paused ? ICON.play : ICON.pause;
}
function setMuteIcon() {
  P.mute.innerHTML = P.v.muted || !P.v.volume ? ICON.mute : ICON.vol;
}

/* popups */
const POPS = ["next", "eps", "tracks", "speed"];
const POP_EL = { next: () => P.nextPop, eps: () => P.epsPop, tracks: () => P.trkPop, speed: () => P.speedPop };
const popEl = (id) => POP_EL[id]();
function anyPop() {
  return POPS.some((p) => popEl(p).classList.contains("on"));
}
function closePops() {
  POPS.forEach((p) => popEl(p).classList.remove("on"));
  if (P.pauseInfo) refreshPause();
}
function togglePop(id) {
  const el = popEl(id);
  const was = el.classList.contains("on");
  closePops();
  if (!was) {
    el.classList.add("on");
    wakeUi();
    const first = visibleFocusables(el)[0];
    if (first) focusEl(first);
  }
  refreshPause();
}

/* pause details (Netflix-style "you're watching" screen) */
function setPauseDetails() {
  const c = P.ctx;
  if (!c) return;
  const info = c.info || {};
  const meta = [];
  P.pauseTitle.textContent = c.title || c.matchName || "";
  if (c.type === "tv") {
    const ei = c.epInfo;
    if (ei?.name) meta.push(`Episode ${c.ep} · ${ei.name}`);
    else meta.push(`S${c.se} E${c.ep}`);
    if (ei?.runtime) meta.push(`${ei.runtime}m`);
    if (ei?.air_date) meta.push(String(ei.air_date).slice(0, 4));
    if (ei?.rating) meta.push(`★ ${ei.rating}`);
    P.pauseDesc.textContent = ei?.overview || info.overview || "";
  } else {
    if (info.year) meta.push(info.year);
    if (info.runtime) meta.push(`${info.runtime}m`);
    if (info.rating) meta.push(`★ ${info.rating}`);
    (info.genres || []).slice(0, 3).forEach((g) => meta.push(g));
    P.pauseDesc.textContent = info.overview || "";
  }
  P.pauseMeta.textContent = meta.join("  ·  ");
  P.pauseDesc.hidden = !P.pauseDesc.textContent;
}
function refreshPause() {
  const show =
    P.open &&
    !!P.v.src &&
    P.v.paused &&
    !P.empty.classList.contains("on") &&
    !anyPop();
  setPauseDetails();
  P.pauseInfo.classList.toggle("on", show);
}

/* auto-hide chrome */
function wakeUi() {
  P.ui.classList.remove("hide");
  clearTimeout(P.hideTimer);
  if (P.v.paused || !P.open) return;
  P.hideTimer = setTimeout(() => {
    if (!P.v.paused && !anyPop()) {
      if (P.ui.contains(document.activeElement)) document.activeElement.blur();
      P.ui.classList.add("hide");
    }
  }, 3200);
}
P.el.addEventListener("mousemove", wakeUi);
P.el.addEventListener("pointerdown", wakeUi);
P.el.addEventListener("touchstart", wakeUi, { passive: true });

/* loading / error / match picker */
function showLoading(msg) {
  P.spinner.style.display = "block";
  P.msg.innerHTML = esc(msg || "Loading…");
  P.extra.innerHTML = "";
  P.empty.classList.add("on");
}
function hideEmpty() {
  P.empty.classList.remove("on");
  if (P.pauseInfo) refreshPause();
}
function showErrorPanel(title, message, opts = {}) {
  P.spinner.style.display = "none";
  P.msg.innerHTML = `<b>${esc(title)}</b>${esc(message)}`;
  P.extra.innerHTML = `
    <div class="empty-actions">
      ${opts.retry ? `<button class="btn btn-primary" id="emptyRetry">Retry</button>` : ""}
      <button class="btn btn-ghost" id="emptyBack">Back to title</button>
    </div>`;
  P.empty.classList.add("on");
  $("#emptyRetry")?.addEventListener("click", () => opts.retry());
  $("#emptyBack")?.addEventListener("click", () => {
    hideEmpty();
    location.hash = P.ctx?.backHref || "#/";
  });
  requestAnimationFrame(() => focusEl(P.extra.querySelector(".match-item") || $("#emptyBack")));
}
function showMatchPanel(resolved, se, ep) {
  P.spinner.style.display = "none";
  P.msg.innerHTML = `<b>Pick the right title</b>Nothing matched automatically. Pick the right one and it plays here.`;
  const picks = (resolved.suggestions?.length ? resolved.suggestions : resolved.candidates || []).slice(0, 10);
  const rows = picks
    .map(
      (m) => `<button class="match-item" data-slug="${esc(m.slug)}">
        <span>${esc(m.name)}</span>
        <span class="match-meta">${esc([m.year, m.type === "tv" ? "Series" : m.type === "movie" ? "Movie" : ""].filter(Boolean).join(" · "))}</span>
      </button>`
    )
    .join("");
  P.extra.innerHTML = `
    ${rows ? `<div class="match-list">${rows}</div>` : `<p style="color:#9b9bb0;font-size:13px">No matching titles found for this one.</p>`}
    <div class="empty-actions">
      <button class="btn btn-ghost" id="emptyBack">Back to title</button>
    </div>`;
  P.empty.classList.add("on");
  P.extra.querySelectorAll(".match-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      hideEmpty();
      goWatch(P.ctx.slug, se, ep, btn.dataset.slug);
    });
  });
  $("#emptyBack")?.addEventListener("click", () => {
    hideEmpty();
    location.hash = P.ctx?.backHref || "#/";
  });
  requestAnimationFrame(() => focusEl(P.extra.querySelector(".match-item") || $("#emptyRetry") || $("#emptyBack")));
}

function waitMetadata(timeout = 15000) {
  return new Promise((resolve) => {
    if (P.v.readyState >= 1) return resolve();
    const done = () => {
      P.v.removeEventListener("loadedmetadata", done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeout);
    P.v.addEventListener("loadedmetadata", done);
  });
}

/* playback controls */
function togglePlay() {
  if (!P.v.src) return;
  if (P.v.paused) P.v.play().catch(() => {});
  else P.v.pause();
  wakeUi();
}
function skip(n) {
  if (!P.v.duration) return;
  P.v.currentTime = Math.min(P.v.duration || 1e9, Math.max(0, P.v.currentTime + n));
  syncTime();
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else P.el.requestFullscreen?.().catch(() => {});
}

P.v.addEventListener("click", () => {
  if (ctxLongFired) {
    ctxLongFired = false;
    return;
  }
  if (P.empty.classList.contains("on")) return;
  if (ctxOpen()) {
    closeCtx();
    return;
  }
  if (anyPop()) {
    closePops();
    return;
  }
  togglePlay();
});
P.el.addEventListener("click", (e) => {
  if (e.target !== P.el && e.target !== P.ui) return;
  if (P.empty.classList.contains("on")) return;
  if (ctxOpen()) {
    closeCtx();
    return;
  }
  if (anyPop()) {
    closePops();
    return;
  }
  togglePlay();
});
P.v.addEventListener("play", () => {
  setPlayIcon();
  wakeUi();
  refreshPause();
});
P.v.addEventListener("pause", () => {
  setPlayIcon();
  P.ui.classList.remove("hide");
  clearTimeout(P.hideTimer);
  refreshPause();
});
P.v.addEventListener("error", () => {
  if (!P.v.src || !P.open) return;
  showErrorPanel("Playback failed", "The stream was interrupted or that quality is unavailable. Try another quality or reload.", {
    retry: () => openPlayer(P.ctx.slug, new URLSearchParams({ se: String(P.ctx.se), ep: String(P.ctx.ep) })),
  });
});
P.playBtn.addEventListener("click", togglePlay);
P.rw.addEventListener("click", () => skip(-10));
P.fw.addEventListener("click", () => skip(10));
P.backBtn.addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  location.hash = P.ctx?.backHref || "#/";
});
P.matchBtn.addEventListener("click", () => {
  if (!P.matches.length || !P.ctx) return;
  const rows = P.matches
    .map(
      (m) => `<button class="match-item" data-slug="${esc(m.slug)}">
        <span>${esc(m.name)}</span>
        <span class="match-meta">${esc([m.year, m.type === "tv" ? "Series" : m.type === "movie" ? "Movie" : ""].filter(Boolean).join(" · "))}</span>
      </button>`
    )
    .join("");
  P.spinner.style.display = "none";
  P.msg.innerHTML = `<b>Change match</b>Current: ${esc(P.ctx.matchName || P.ctx.title)}`;
  P.extra.innerHTML = `<div class="match-list">${rows}</div>
    <div class="empty-actions"><button class="btn btn-ghost" id="emptyBack">Cancel</button></div>`;
  P.empty.classList.add("on");
  P.extra.querySelectorAll(".match-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      hideEmpty();
      goWatch(P.ctx.slug, P.ctx.se, P.ctx.ep, btn.dataset.slug);
    });
  });
  $("#emptyBack")?.addEventListener("click", () => hideEmpty());
  requestAnimationFrame(() => focusEl(P.extra.querySelector(".match-item") || $("#emptyBack")));
});

P.volR.addEventListener("input", () => {
  P.v.volume = Number(P.volR.value);
  P.v.muted = P.v.volume === 0;
  setMuteIcon();
  LS.write(LS.prefs, { ...LS.read(LS.prefs, {}), volume: P.v.volume });
});
P.mute.addEventListener("click", () => {
  P.v.muted = !P.v.muted;
  setMuteIcon();
});
P.fsBtn.addEventListener("click", toggleFullscreen);
$("#reportBtn").addEventListener("click", () => {
  const t = P.ctx?.title || "this title";
  pToast(`Reported · ${t}. We'll check the stream.`);
});
$("#loadSub").addEventListener("click", () => $("#subFile").click());
$("#subFile").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    const raw = await file.text();
    const vtt = toVtt(raw);
    if (!vtt.trim()) throw new Error("empty file");
    const code = `local-${Date.now()}`;
    P.subtitles = P.subtitles.filter((s) => !String(s.code || "").startsWith("local-"));
    P.subtitles.push({ code, language: file.name.replace(/\.[^.]+$/, ""), local: true, vtt });
    P.subCode = code;
    buildTracks();
    P.trkPop.classList.add("on");
    await applySubtitle(code);
  } catch (err) {
    pToast(`Couldn't load subtitles: ${err.message}`);
  }
});

function toVtt(text) {
  let s = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (/^\s*WEBVTT/.test(s)) return s;
  s = s.replace(/(\d{1,2}:\d{2}(?::\d{2})?)[,.](\d{3})/g, (m, t, ms) => {
    const parts = t.split(":");
    if (parts.length === 2) parts.unshift("0");
    return `${parts[0].padStart(2, "0")}:${parts[1]}:${parts[2]}.${ms}`;
  });
  return "WEBVTT\n\n" + s.trim() + "\n";
}

/* seek bar */
const seekFromEvent = (ev) => {
  const rect = P.bar.getBoundingClientRect();
  const x = (ev.touches ? ev.touches[0].clientX : ev.clientX) - rect.left;
  const ratio = Math.min(1, Math.max(0, x / rect.width));
  if (P.v.duration) P.v.currentTime = ratio * P.v.duration;
};
let dragging = false;
P.bar.addEventListener("pointerdown", (e) => {
  if (!P.v.duration) return;
  dragging = true;
  try {
    P.bar.setPointerCapture(e.pointerId);
  } catch {}
  seekFromEvent(e);
});
P.bar.addEventListener("pointermove", (e) => {
  if (dragging) seekFromEvent(e);
});
P.bar.addEventListener("pointerup", () => (dragging = false));
P.bar.addEventListener("pointercancel", () => (dragging = false));

/* time text + fill */
function syncTime() {
  const d = P.v.duration || 0;
  const t = P.v.currentTime || 0;
  P.fill.style.width = `${d ? (t / d) * 100 : 0}%`;
  P.time.textContent = d ? `-${fmtTime(d - t)}` : "0:00";
}
P.v.addEventListener("timeupdate", () => {
  const d = P.v.duration || 0;
  const t = P.v.currentTime || 0;
  syncTime();
  if (P.ctx?.next && d && d - t < 35 && d - t > 0 && !P.epsPop.classList.contains("on") && !P.trkPop.classList.contains("on")) {
    showNextCard();
  } else if (P.nextPop.classList.contains("on") && (!d || d - t >= 35)) {
    hideNextCard();
  }
});
P.v.addEventListener("ended", () => {
  setPlayIcon();
  if (P.ctx?.next) showNextCard();
});

/* next episode card */
function showNextCard() {
  const nx = P.ctx?.next;
  if (!nx) return;
  P.nextTxt.innerHTML = `<b>${esc(nx.label || `S${nx.se} E${nx.ep}`)}</b><small>${esc(nx.name || "")}</small>`;
  P.nextPop.classList.add("on");
  wakeUi();
  focusEl(P.nextIn);
}
function hideNextCard() {
  P.nextPop.classList.remove("on");
}
P.nextIn.addEventListener("click", () => {
  const nx = P.ctx?.next;
  if (nx) goWatch(P.ctx.slug, nx.se, nx.ep);
});
let nextHoldTimer = null;
let nextHeld = false;
const cancelNextHold = () => {
  clearTimeout(nextHoldTimer);
  nextHoldTimer = null;
};
P.nextBtn.addEventListener("pointerdown", (e) => {
  if (P.ctx?.type !== "tv") return;
  if (e.button && e.button !== 0) return;
  nextHeld = false;
  cancelNextHold();
  nextHoldTimer = setTimeout(() => {
    nextHeld = true;
    openEpisodes();
  }, 420);
});
["pointerup", "pointerleave", "pointercancel"].forEach((t) => P.nextBtn.addEventListener(t, cancelNextHold));
P.nextBtn.addEventListener("contextmenu", (e) => e.preventDefault());
P.nextBtn.addEventListener("click", () => {
  if (nextHeld) {
    nextHeld = false;
    cancelNextHold();
    return;
  }
  const nx = P.ctx?.next;
  if (nx) goWatch(P.ctx.slug, nx.se, nx.ep);
  else if (P.ctx?.type === "tv") openEpisodes();
  else pToast("Last episode");
});

/* episodes panel (Netflix-style thumbnail cards) */
async function openEpisodes() {
  if (!P.ctx) return;
  closePops();
  P.epsPop.classList.add("on");
  P.epsTitle.textContent = "Episodes";
  wakeUi();
  refreshPause();
  await drawEpisodes();
}
P.epsBtn.addEventListener("click", () => {
  const wasOpen = P.epsPop.classList.contains("on");
  if (wasOpen) {
    closePops();
    return;
  }
  openEpisodes();
});
P.epsClose.addEventListener("click", (e) => {
  e.stopPropagation();
  closePops();
});

function epCardHtml(e, curEp) {
  const current = e.ep === curEp;
  const label = current ? "Currently Playing" : e.ep === curEp + 1 ? "New Episode" : "";
  return `<div class="ep-card ${current ? "cur" : ""}" data-ep="${e.ep}" tabindex="0" role="button">
    <div class="ep-thumb">
      ${e.still_url ? `<img loading="lazy" src="${esc(e.still_url)}" alt="" />` : `<div class="ep-thumb-fallback">${e.ep}</div>`}
      ${label ? `<span class="ep-badge ${current ? "now" : ""}">${label}</span>` : ""}
      ${current ? `<span class="ep-progress"><i></i></span>` : ""}
    </div>
    <b class="ep-name"><span class="ep-n">${e.ep}.</span> ${esc(e.name || `Episode ${e.ep}`)}</b>
    ${e.runtime ? `<small class="ep-dur">${esc(`${e.runtime}m`)}</small>` : ""}
    ${e.overview ? `<p class="ep-desc">${esc(e.overview)}</p>` : ""}
  </div>`;
}

async function drawEpisodes() {
  const ctx = P.ctx;
  if (!ctx) return;
  const list = P.epsList;
  const seasonsBox = P.epsSeasons;
  list.innerHTML = `<div class="ep-card ep-loading"><div class="ep-thumb"><div class="ep-thumb-fallback">…</div></div></div>`;
  let eps = [];
  try {
    const data = await getSeason(ctx.id, ctx.se);
    eps = (data.episodes || []).map((e) => ({
      ep: e.ep,
      name: e.name,
      overview: e.overview || "",
      still_url: e.still_url || null,
      runtime: e.runtime || null,
    }));
  } catch {
    const count =
      ctx.seasons?.find((s) => s.season === ctx.se)?.episode_count ||
      ctx.info?.seasons?.find((s) => s.season === ctx.se)?.episode_count ||
      1;
    eps = Array.from({ length: count }, (_, i) => ({
      ep: i + 1,
      name: `Episode ${i + 1}`,
      overview: "",
      still_url: null,
      runtime: null,
    }));
  }
  if (P.ctx !== ctx) return;
  const cur = eps.find((e) => e.ep === ctx.ep);
  if (cur) {
    ctx.epInfo = cur;
    setPauseDetails();
    refreshPause();
  }

  if (seasonsBox) {
    if (ctx.seasonList?.length > 1) {
      seasonsBox.innerHTML = ctx.seasonList
        .map(
          (s) =>
            `<button class="ep-season ${s.season === ctx.se ? "on" : ""}" tabindex="0" role="button" data-se="${s.season}">Season ${s.season}</button>`
        )
        .join("");
      seasonsBox.hidden = false;
      seasonsBox.querySelectorAll(".ep-season").forEach((b) =>
        b.addEventListener("click", () => {
          goWatch(ctx.slug, Number(b.dataset.se), 1);
        })
      );
    } else {
      seasonsBox.innerHTML = "";
      seasonsBox.hidden = true;
    }
  }
  list.innerHTML = eps.map((e) => epCardHtml(e, ctx.ep)).join("");
  list.querySelectorAll(".ep-card[data-ep]").forEach((el) =>
    el.addEventListener("click", () => {
      goWatch(ctx.slug, ctx.se, Number(el.dataset.ep));
    })
  );
  if (P.epsPop.classList.contains("on")) {
    const focusCard = list.querySelector(".ep-card.cur") || list.querySelector(".ep-card[data-ep]");
    if (focusCard) {
      focusEl(focusCard);
      focusCard.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
    }
  }
}

/* speed popup */
P.spdBtn.addEventListener("click", () => togglePop("speed"));
P.speedR.addEventListener("input", () => {
  P.speed = Number(P.speedR.value);
  P.v.playbackRate = P.speed;
  P.speedV.textContent = `${P.speed}x`;
});

/* tracks popup: quality / audio / subtitles */
P.trkBtn.addEventListener("click", () => {
  buildTracks();
  togglePop("tracks");
});

function mkOpt(list, label, hint, selected, onClick) {
  const d = document.createElement("div");
  d.className = "opt" + (selected ? " sel" : "");
  d.tabIndex = 0;
  d.setAttribute("role", "button");
  d.innerHTML = `<span>${esc(label)}</span>${hint ? `<small>${esc(hint)}</small>` : ""}`;
  d.addEventListener("click", onClick);
  list.appendChild(d);
}

function buildTracks() {
  const Q = P.qualityList;
  const A = P.audioList;
  const S = P.subList;
  const cols = [Q, A, S];
  const activeCol = cols.findIndex((c) => c.contains(document.activeElement));
  Q.innerHTML = A.innerHTML = S.innerHTML = "";

  // Quality: Auto (best available) + every resolution the CDN returned
  const resMap = new Map();
  for (const s of P.sources) {
    const r = parseInt(s.resolution, 10);
    if (!r) continue;
    const prev = resMap.get(r);
    if (!prev || Number(s.size_bytes) > Number(prev.size_bytes)) resMap.set(r, s);
  }
  mkOpt(Q, "Auto", "best available", P.quality === "auto", () => {
    P.quality = "auto";
    buildTracks();
    applyQuality("auto");
  });
  [...resMap.entries()]
    .sort((a, b) => b[0] - a[0])
    .forEach(([r, s]) => {
      mkOpt(Q, `${r}p`, fmtSize(s.size_bytes), P.quality === String(r), () => {
        P.quality = String(r);
        buildTracks();
        applyQuality(String(r));
      });
    });

  // Audio: dubs + original
  if (P.audioTracks.length) {
    P.audioTracks.forEach((t) => {
      mkOpt(A, t.label, t.hint || "", P.audioId === t.id, () => {
        if (P.audioId === t.id) return;
        P.audioId = t.id;
        buildTracks();
        switchAudio(t.id);
      });
    });
  } else {
    mkOpt(A, "Original Audio", "", true, () => {});
  }

  // Subtitles: Off + every caption language the CDN returned
  mkOpt(S, "Off", "", P.subCode === "off", () => {
    P.subCode = "off";
    buildTracks();
    applySubtitle("off");
  });
  P.subtitles.forEach((s) => {
    const code = s.code || s.language;
    mkOpt(S, s.language || code, (s.code || "").toLowerCase(), P.subCode === code, () => {
      P.subCode = code;
      buildTracks();
      applySubtitle(code);
    });
  });
  if (!P.subtitles.length) {
    const d = document.createElement("div");
    d.className = "opt";
    d.style.color = "#777";
    d.textContent = "No subtitles";
    S.appendChild(d);
  }
  if (P.trkPop.classList.contains("on") && activeCol >= 0 && !P.trkPop.contains(document.activeElement)) {
    const col = cols[activeCol];
    const target = col.querySelector(".opt.sel") || col.querySelector(".opt");
    if (target) focusEl(target);
  }
}

async function applyQuality(quality) {
  if (!P.ctx) return;
  const t = P.v.currentTime;
  const playing = !P.v.paused;
  P.v.src = watchSrc(P.ctx.playId, P.ctx.playSlug, P.ctx.se, P.ctx.ep, quality);
  await waitMetadata();
  if (t > 1) {
    try {
      P.v.currentTime = t;
    } catch {}
  }
  if (playing) P.v.play().catch(() => {});
  pToast(`Quality: ${quality === "auto" ? "Auto" : `${quality}p`}`);
}

async function applySubtitle(code) {
  P.v.querySelectorAll("track").forEach((t) => t.remove());
  if (P.activeSubUrl) {
    URL.revokeObjectURL(P.activeSubUrl);
    P.activeSubUrl = null;
  }
  if (code === "off") return;
  const sub = P.subtitles.find((s) => (s.code || s.language) === code);
  if (!sub) return;
  try {
    let vtt;
    if (sub.local) {
      vtt = sub.vtt;
    } else {
      const apiBase = String(window.__BANDIT_API_BASE__ || "").replace(/\/+$/, "");
      const res = await fetch(`${apiBase}/api/subtitle?u=${encodeURIComponent(sub.url)}`);
      if (!res.ok) throw new Error(`subtitle ${res.status}`);
      vtt = await res.text();
    }
    P.activeSubUrl = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
    const track = document.createElement("track");
    track.kind = "subtitles";
    track.label = sub.language || code;
    track.srclang = sub.code || "en";
    track.src = P.activeSubUrl;
    track.default = true;
    P.v.appendChild(track);
    if (track.track) track.track.mode = "showing";
    track.addEventListener("load", () => {
      if (track.track) track.track.mode = "showing";
    });
    pToast(`Subtitles: ${sub.language || code}`);
  } catch (err) {
    pToast(`Couldn't load subtitles: ${err.message}`);
  }
}

async function switchAudio(trackId) {
  const track = P.audioTracks.find((a) => a.id === trackId);
  if (!track || !P.ctx) return;
  const t = P.v.currentTime;
  const playing = !P.v.paused;
  const prevQuality = P.quality;
  pToast(`Switching to ${track.label}…`);
  try {
    const data = await api(streamApi(track.subjectId || P.ctx.subjectId, track.detailPath || P.ctx.baseDetailPath, P.ctx.se, P.ctx.ep));
    if (!data.sources?.length) throw new Error("No streams for this audio track");

    P.ctx.playId = track.subjectId || P.ctx.subjectId;
    P.ctx.playSlug = track.detailPath || P.ctx.baseDetailPath;
    P.sources = data.sources;
    P.subtitles = data.subtitles || [];
    const keep =
      prevQuality !== "auto" && P.sources.some((s) => String(parseInt(s.resolution, 10)) === prevQuality) ? prevQuality : "auto";
    P.quality = keep;

    P.v.src = watchSrc(P.ctx.playId, P.ctx.playSlug, P.ctx.se, P.ctx.ep, keep);
    await waitMetadata();
    if (t > 1) {
      try {
        P.v.currentTime = t;
      } catch {}
    }
    if (playing) P.v.play().catch(() => {});

    if (P.subCode !== "off" && P.subtitles.some((s) => (s.code || s.language) === P.subCode)) await applySubtitle(P.subCode);
    else if (P.subCode !== "off") {
      P.subCode = "off";
      await applySubtitle("off");
    }
    buildTracks();
    pToast(`Audio: ${track.label}`);
  } catch (err) {
    pToast(`Couldn't switch audio: ${err.message}`);
  }
}

/* compute the next episode from season counts (fallback: TMDB) */
function computeNext(resolved, info, se, ep) {
  const seasons = (resolved.seasons?.length
    ? resolved.seasons
    : (info?.seasons || []).map((s) => ({ season: s.season, episode_count: s.episode_count }))
  ).filter((s) => s.episode_count > 0);
  if (!seasons.length) return null;
  const cur = seasons.find((s) => s.season === se);
  let nxt = null;
  if (cur && ep < cur.episode_count) nxt = { se, ep: ep + 1 };
  else {
    const idx = seasons.findIndex((s) => s.season === se);
    const after = seasons[idx + 1];
    if (after) nxt = { se: after.season, ep: 1 };
  }
  if (!nxt) return null;
  return { ...nxt, label: `S${nxt.se} E${nxt.ep}`, name: "" };
}

/* ────────────────────────── openPlayer ────────────────────────── */

let openSeq = 0;

async function openPlayer(slug, params) {
  const token = ++openSeq;
  const [type, id] = splitSlug(slug);
  if (!type || !id) {
    location.hash = "#/";
    return;
  }
  const se = Number(params.get("se") ?? (type === "tv" ? 1 : 0)) || (type === "tv" ? 1 : 0);
  const ep = Number(params.get("ep") ?? (type === "tv" ? 1 : 0)) || (type === "tv" ? 1 : 0);
  const forcedSlug = (params.get("mb") || "").trim();
  P.embed = !!EMBED;

  if (!P.open) {
    P.open = true;
    P.el.classList.add("on");
    document.body.classList.add("player-open");
    document.body.style.overflow = "hidden";
  }
  clearInterval(P.saveTimer);
  closePops();
  closeCtx();
  P.pauseInfo.classList.remove("on");
  P.ui.classList.remove("hide");
  P.matches = [];
  P.sources = [];
  P.subtitles = [];
  P.audioTracks = [];
  P.seasonEps = null;
  P.quality = "auto";
  P.audioId = "orig";
  P.subCode = "off";
  P.speed = 1;
  P.v.playbackRate = 1;
  P.speedR.value = "1";
  P.speedV.textContent = "1x";
  P.v.pause();
  P.v.removeAttribute("src");
  P.v.load();
  P.nextBtn.hidden = true;
  P.epsBtn.hidden = type !== "tv";
  P.matchBtn.hidden = true;
  P.fill.style.width = "0%";
  P.time.textContent = "0:00";
  P.ctx = {
    slug,
    type,
    id,
    se,
    ep,
    title: "",
    backHref: `#/title/${slug}`,
    subjectId: null,
    playId: null,
    playSlug: null,
    baseDetailPath: null,
    matchName: "",
    info: null,
    epInfo: null,
    seasons: [],
    seasonList: [],
    next: null,
    fromTv: tvNavUsed,
  };
  tvNavUsed = false;

  const prefs = LS.read(LS.prefs, {});
  P.v.volume = typeof prefs.volume === "number" ? prefs.volume : 1;
  P.volR.value = String(P.v.volume);
  P.v.muted = false;
  setMuteIcon();
  setPlayIcon();

  P.titleEl.textContent = "Loading…";
  P.subEl.textContent = "";
  document.title = "Bandit — Loading…";
  showLoading("Loading title…");

  // 1. TMDB metadata
  let info = null;
  try {
    info = await getTitle(type, id);
  } catch {}
  if (token !== openSeq) return;
  P.ctx.info = info;
  const titleText = info?.name || slug;
  P.ctx.title = titleText;
  P.titleEl.textContent = titleText;
  P.subEl.textContent = type === "tv" ? `Season ${se} · Episode ${ep}` : info?.year || "";
  document.title = `${titleText} — Bandit`;
  if (info?.seasons?.length) P.ctx.seasonList = info.seasons;

  // 2. Resolve the stream (or use the manual pick from ?mb=)
  showLoading("Finding your stream…");
  let resolved;
  try {
    resolved = await resolvePlay({
      type,
      id,
      se: type === "tv" ? se : "0",
      ep: type === "tv" ? ep : "0",
      title: info?.name || "",
      year: info?.year || "",
      ...(info?.original_name ? { alt: info.original_name } : {}),
      ...(info?.imdb_id ? { imdb: info.imdb_id } : {}),
      ...(forcedSlug ? { slug: forcedSlug } : {}),
    });
  } catch (err) {
    if (token !== openSeq) return;
    showErrorPanel("Couldn't resolve playback", err.message, { retry: () => openPlayer(slug, params) });
    return;
  }
  if (token !== openSeq) return;

  if (!resolved.available) {
    showMatchPanel(resolved, type === "tv" ? se : 0, type === "tv" ? ep : 0);
    return;
  }

  P.ctx.subjectId = resolved.subject_id;
  P.ctx.playId = resolved.subject_id;
  P.ctx.playSlug = resolved.detail_path;
  P.ctx.baseDetailPath = resolved.detail_path;
  P.ctx.matchName = resolved.match?.name || titleText;
  P.subEl.textContent = `${type === "tv" ? `S${se}E${ep} · ` : ""}${P.ctx.matchName}`;

  // Alternates for the "wrong title?" button
  const seen = new Set([resolved.detail_path]);
  P.matches = [...(resolved.candidates || []), ...(resolved.suggestions || [])]
    .filter((m) => m && m.slug && !seen.has(m.slug) && seen.add(m.slug))
    .slice(0, 8);
  P.matchBtn.hidden = !P.matches.length;

  // Audio tracks from dubs
  const dubs = Array.isArray(resolved.dubs) ? resolved.dubs : [];
  P.audioTracks = [{ id: "orig", label: "Original Audio", hint: "", subjectId: resolved.subject_id, detailPath: resolved.detail_path }];
  for (const d of dubs) {
    if (!d || !d.subjectId) continue;
    if (d.original) continue;
    if (d.type !== 0) continue; // type 1 = subtitle-only variant
    P.audioTracks.push({
      id: String(d.subjectId),
      label: d.lanName || `${d.lanCode || "Audio"} dub`,
      hint: (d.lanCode || "").toUpperCase(),
      subjectId: String(d.subjectId),
      detailPath: d.detailPath || resolved.detail_path,
    });
  }

  // Next episode + episode counts
  P.ctx.seasons = resolved.seasons || [];
  if (type === "tv") {
    try {
      const sd = await getSeason(id, se);
      const curEp = sd.episodes?.find((e) => e.ep === ep);
      if (curEp) {
        P.ctx.epInfo = {
          ep: curEp.ep,
          name: curEp.name,
          overview: curEp.overview || "",
          still_url: curEp.still_url || null,
          runtime: curEp.runtime || null,
          air_date: curEp.air_date || null,
          rating: curEp.rating || null,
        };
      }
    } catch {}
  }
  if (type === "tv") {
    const nx = computeNext(resolved, info, se, ep);
    if (nx) {
      // enrich next label with the TMDB episode name when available
      try {
        const sd = await getSeason(id, nx.se);
        const epInfo = sd.episodes?.find((e) => e.ep === nx.ep);
        if (epInfo?.name) nx.name = epInfo.name;
      } catch {}
      P.ctx.next = nx;
      P.nextBtn.hidden = false;
    }
  }
  if (token !== openSeq) return;

  // 3. Streams
  showLoading("Loading stream…");
  let data;
  try {
    data = await api(streamApi(resolved.subject_id, resolved.detail_path, se, ep));
  } catch (err) {
    if (token !== openSeq) return;
    showErrorPanel("Couldn't load the stream", err.message || "No streams found for this episode.", {
      retry: () => openPlayer(slug, params),
    });
    return;
  }
  if (token !== openSeq) return;
  if (!data.sources?.length) {
    showErrorPanel(
      "No streams available",
      "No playable sources for this episode. Try another episode or quality.",
      { retry: () => openPlayer(slug, params) }
    );
    return;
  }

  P.sources = data.sources;
  P.subtitles = data.subtitles || [];

  // 4. Play with resume
  const key = `${type}-${id}:${se}:${ep}`;
  const saved = getProgress()[key];
  const startAt = saved?.time > 15 && (!saved.duration || saved.time < saved.duration - 20) ? saved.time : 0;

  hideEmpty();
  P.v.src = watchSrc(resolved.subject_id, resolved.detail_path, se, ep, "auto");
  await waitMetadata();
  if (token !== openSeq) return;
  if (startAt) {
    try {
      P.v.currentTime = startAt;
      pToast(`Resuming at ${fmtTime(startAt)}`);
    } catch {}
  }
  try {
    await P.v.play();
    setPlayIcon();
  } catch {
    setPlayIcon();
  }

  // 5. Save progress
  P.saveTimer = setInterval(() => {
    if (!P.open || !P.v.duration || P.v.currentTime < 1) return;
    saveProgress(key, {
      type,
      id: String(id),
      title: titleText,
      poster: info?.poster_url || resolved.poster_url || null,
      se: Number(se),
      ep: Number(ep),
      time: P.v.currentTime,
      duration: P.v.duration,
    });
  }, 4000);

  wakeUi();
  setPauseDetails();
  refreshPause();
}

/* ────────────── title details sheet: right-click / long-press ────────────── */

let ctxLongFired = false;
let ctxPressTimer = null;
let ctxPressStart = null;
const ctxOpen = () => P.ctxSheet.classList.contains("on");
function closeCtx() {
  P.ctxSheet.classList.remove("on");
}
function showCtx() {
  const c = P.ctx;
  if (!c) return;
  const info = c.info || {};
  const isTv = c.type === "tv";
  const ep = isTv ? c.epInfo : null;
  const title = info.name || c.title || c.matchName || "Unknown title";
  const poster = info.poster_url
    ? `<img src="${esc(info.poster_url)}" alt="" />`
    : `<div class="ph" style="font-family:'Bebas Neue',Impact,sans-serif;font-size:34px;position:absolute;inset:0">${esc((title[0] || "?").toUpperCase())}</div>`;
  const backdrop = info.backdrop_url ? `<img src="${esc(info.backdrop_url)}" alt="" />` : "";
  const logo = info.logo_url
    ? `<img class="ctx-logo" src="${esc(info.logo_url)}" alt="${esc(title)}" onerror="this.remove()" />`
    : `<div class="ctx-title">${esc(title)}</div>`;
  const metaParts = [];
  if (isTv) {
    metaParts.push(`S${c.se} E${c.ep}`);
    if (ep?.name) metaParts.push(ep.name);
    if (ep?.runtime) metaParts.push(`${ep.runtime}m`);
  } else {
    if (info.year) metaParts.push(String(info.year));
    if (info.runtime) metaParts.push(fmtRuntime(info.runtime));
  }
  if (info.rating) metaParts.push(`★ ${info.rating}`);
  (info.genres || []).slice(0, 3).forEach((g) => metaParts.push(g));
  const epDesc = isTv ? ep?.overview || "" : "";
  const desc = info.overview || epDesc || "";
  const url = embedUrlFor(c);
  const tmdb = `https://www.themoviedb.org/${isTv ? "tv" : "movie"}/${c.id}`;
  P.ctxCard.innerHTML = `
    <div class="ctx-top">
      <div class="ctx-bg">${backdrop}</div>
      <div class="ctx-poster">${poster}</div>
      <div class="ctx-head">
        <div class="ctx-eyebrow">${isTv ? "Series" : "Movie"} · Now playing</div>
        ${logo}
        <div class="ctx-meta">${metaParts.map((x) => `<span>${esc(x)}</span>`).join(" · ")}</div>
      </div>
    </div>
    ${desc ? `<p class="ctx-desc">${esc(desc)}</p>` : ""}
    ${isTv && ep?.name ? `<div class="ctx-ep"><b>${esc(`Episode ${c.ep} · ${ep.name}`)}</b>${ep.overview ? `<small>${esc(ep.overview)}</small>` : ""}</div>` : ""}
    <div class="ctx-url">${esc(url)}</div>
    <div class="ctx-actions">
      <button class="btn btn-primary" data-ctx="copy">Copy embed URL</button>
      <button class="btn btn-ghost" data-ctx="embed">Copy iframe code</button>
      <a class="btn btn-ghost" href="${tmdb}" target="_blank" rel="noreferrer">TMDB page</a>
      <button class="btn btn-ghost" data-ctx="close">Close</button>
    </div>`;
  P.ctxCard.querySelectorAll("[data-ctx]").forEach((b) =>
    b.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const a = b.dataset.ctx;
      if (a === "close") return closeCtx();
      const txt =
        a === "copy"
          ? url
          : `<iframe src="${url}" width="100%" height="100%" frameborder="0" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`;
      try {
        await navigator.clipboard.writeText(txt);
        pToast(a === "copy" ? "Embed URL copied" : "Iframe code copied");
      } catch {
        pToast(url);
      }
    })
  );
  P.ctxSheet.classList.add("on");
}
P.ctxSheet.addEventListener("click", (e) => {
  if (e.target === P.ctxSheet) closeCtx();
});
P.ctxCard.addEventListener("contextmenu", (e) => e.stopPropagation());
P.el.addEventListener("contextmenu", (e) => {
  if (!P.open) return;
  e.preventDefault();
  if (!P.empty.classList.contains("on")) showCtx();
});
const cancelCtxPress = () => {
  clearTimeout(ctxPressTimer);
  ctxPressTimer = null;
  ctxPressStart = null;
};
P.el.addEventListener("pointerdown", (e) => {
  if (e.pointerType === "mouse" || !P.open || P.empty.classList.contains("on")) return;
  if (e.target.closest && e.target.closest(".ui .bot, .ui .top, .pop, .pause-info, #empty")) return;
  cancelCtxPress();
  ctxPressStart = { x: e.clientX, y: e.clientY };
  ctxPressTimer = setTimeout(() => {
    ctxLongFired = true;
    ctxPressStart = null;
    showCtx();
    if (navigator.vibrate) try { navigator.vibrate(10); } catch {}
  }, 550);
});
P.el.addEventListener("pointermove", (e) => {
  if (!ctxPressStart) return;
  if (Math.hypot(e.clientX - ctxPressStart.x, e.clientY - ctxPressStart.y) > 12) cancelCtxPress();
});
["pointerup", "pointercancel", "pointerleave"].forEach((t) => P.el.addEventListener(t, cancelCtxPress));

/* ────────────────────────── closePlayer + keys ────────────────────────── */

function closePlayer() {
  if (!P.open) return;
  P.open = false;
  clearInterval(P.saveTimer);
  clearTimeout(P.hideTimer);
  openSeq++;
  P.v.pause();
  P.v.removeAttribute("src");
  P.v.load();
  closePops();
  closeCtx();
  P.el.classList.remove("on");
  document.body.classList.remove("player-open");
  document.body.style.overflow = "";
  hideEmpty();
  P.pauseInfo.classList.remove("on");
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

document.addEventListener("keydown", (e) => {
  if (!P.open) return;
  const tag = (e.target?.tagName || "").toLowerCase();
  const isRange = tag === "input" && e.target?.type === "range";
  if (isRange) {
    if (e.key === "Escape" || e.key === "Backspace") {
      e.preventDefault();
      closePops();
      e.target.blur();
    }
    return;
  }
  wakeUi();
  if (ctxOpen()) {
    if (e.key === "Escape" || e.key === "Backspace") {
      e.preventDefault();
      closeCtx();
      return;
    }
    return;
  }

  // Empty panel over the video (match picker / error / loading)
  if (P.empty.classList.contains("on")) {
    if (e.key.startsWith("Arrow")) {
      if (spatialMove(e.key, P.empty)) e.preventDefault();
    } else if (e.key === "Enter" || e.key === " " || e.key === "MediaPlayPause") {
      const a = document.activeElement;
      if (a && a !== document.body && P.empty.contains(a)) {
        e.preventDefault();
        a.click();
      }
    } else if (e.key === "Escape" || e.key === "Backspace") {
      e.preventDefault();
      const backBtn = $("#emptyBack");
      if (backBtn) backBtn.click();
    }
    return;
  }

  // D-pad inside an open popup
  const openPop = POPS.map(popEl).find((el) => el.classList.contains("on"));
  if (openPop) {
    if (e.key.startsWith("Arrow")) {
      e.preventDefault();
      spatialMove(e.key, openPop);
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const a = document.activeElement;
      if (a && openPop.contains(a)) a.click();
      return;
    }
    if (e.key === "Escape" || e.key === "Backspace" || e.key === "BrowserBack" || e.key === "GoBack") {
      e.preventDefault();
      closePops();
      return;
    }
  }

  // TV mode: D-pad moves across player controls, OK activates focused control
  if (document.body.classList.contains("tv")) {
    if (e.key === " " || e.key === "k" || e.key === "MediaPlayPause") {
      e.preventDefault();
      togglePlay();
      return;
    }
    if (e.key === "Enter") {
      const a = document.activeElement;
      e.preventDefault();
      if (a && a !== P.el && P.ui.contains(a)) {
        if (a === P.bar) return;
        if (a.tagName === "INPUT" && a.type === "range") return;
        a.click();
        return;
      }
      togglePlay();
      return;
    }
    if (e.key.startsWith("Arrow")) {
      const a = document.activeElement;
      if (a === P.bar && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        skip(e.key === "ArrowRight" ? 10 : -10);
        return;
      }
      if (a && P.ui.contains(a) && a.tagName === "INPUT" && a.type === "range") {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") return;
      }
      if (a === P.mute && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        P.v.volume = Math.min(1, Math.max(0, P.v.volume + (e.key === "ArrowUp" ? 0.1 : -0.1)));
        P.volR.value = String(P.v.volume);
        P.v.muted = false;
        setMuteIcon();
        return;
      }
      e.preventDefault();
      wakeUi();
      const list = visibleFocusables(P.ui);
      if (!list.length) return;
      if (!a || !P.ui.contains(a) || a === P.el) {
        const start = list.find((el) => el === P.playBtn) || list[0];
        focusEl(start);
      } else {
        spatialMove(e.key, P.ui);
      }
      return;
    }
    if (e.key === "Escape" || e.key === "Backspace" || e.key === "BrowserBack" || e.key === "GoBack") {
      if (document.fullscreenElement) return;
      const a = document.activeElement;
      if (a && a !== P.el && P.ui.contains(a)) {
        e.preventDefault();
        a.blur();
        return;
      }
      if (anyPop()) closePops();
      else location.hash = P.ctx?.backHref || "#/";
      return;
    }
    if (e.key === "MediaTrackNext") {
      e.preventDefault();
      if (P.ctx?.next) goWatch(P.ctx.slug, P.ctx.next.se, P.ctx.next.ep);
      else skip(10);
      return;
    }
    if (e.key === "MediaTrackPrevious") {
      e.preventDefault();
      skip(-10);
      return;
    }
  }

  if (e.key === " " || e.key === "k" || e.key === "MediaPlayPause") {
    e.preventDefault();
    togglePlay();
  } else if (e.key === "Enter") {
    e.preventDefault();
    togglePlay();
  } else if (e.key === "ArrowRight" || e.key === "l") {
    e.preventDefault();
    skip(10);
  } else if (e.key === "ArrowLeft" || e.key === "j") {
    e.preventDefault();
    skip(-10);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    P.v.volume = Math.min(1, P.v.volume + 0.05);
    P.volR.value = String(P.v.volume);
    P.v.muted = false;
    setMuteIcon();
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    P.v.volume = Math.max(0, P.v.volume - 0.05);
    P.volR.value = String(P.v.volume);
    setMuteIcon();
  } else if (e.key === "f") {
    toggleFullscreen();
  } else if (e.key === "m") {
    P.mute.click();
  } else if (e.key === "MediaTrackNext") {
    e.preventDefault();
    if (P.ctx?.next) goWatch(P.ctx.slug, P.ctx.next.se, P.ctx.next.ep);
    else skip(10);
  } else if (e.key === "MediaTrackPrevious") {
    e.preventDefault();
    skip(-10);
  } else if (e.key === "Escape" || e.key === "Backspace") {
    if (document.fullscreenElement) return;
    if (anyPop()) closePops();
    else location.hash = P.ctx?.backHref || "#/";
  }
});

/* TV / remote navigation outside the player */
document.addEventListener("keydown", (e) => {
  if (P.open) return;
  const tag = (e.target?.tagName || "").toLowerCase();
  const isField = tag === "input" || tag === "textarea" || tag === "select";
  if (tvSearchOpen) {
    if (isField && e.key === "Backspace") return;
    if (e.key.startsWith("Arrow")) {
      if (spatialMove(e.key, tvSearchEl)) {
        e.preventDefault();
        tvNavUsed = true;
      }
      return;
    }
    if (e.key === "Escape" || e.key === "Backspace" || e.key === "BrowserBack" || e.key === "GoBack") {
      e.preventDefault();
      closeTvSearch();
    }
    return;
  }
  if (isField) {
    if (e.key === "Escape") e.target.blur();
    return;
  }
  if (e.key.startsWith("Arrow")) {
    if (spatialMove(e.key, document)) {
      e.preventDefault();
      tvNavUsed = true;
    }
  } else if (e.key === "Escape" || e.key === "Backspace" || e.key === "BrowserBack" || e.key === "GoBack") {
    if (location.hash && location.hash !== "#/" && location.hash !== "#") {
      e.preventDefault();
      history.back();
    }
  }
});

/* ────────────────────────── router ────────────────────────── */

function parseHash() {
  const raw = location.hash.replace(/^#/, "") || "/";
  const [path, query = ""] = raw.split("?");
  return { path, params: new URLSearchParams(query) };
}

function focusForTv() {
  if (!tvNavUsed && !document.body.classList.contains("tv")) return;
  if (tvSearchOpen) return;
  tvNavUsed = false;
  const target =
    document.querySelector("#view .hero .btn-primary") ||
    document.querySelector("#view .d-actions .btn-primary") ||
    document.querySelector("#view .card") ||
    document.querySelector("#view select") ||
    document.querySelector("#nav .tab.on") ||
    document.querySelector("#side a.on");
  if (target) focusEl(target);
}

async function route() {
  const { path, params } = parseHash();
  const seg = path.split("/").filter(Boolean);

  if (seg[0] === "watch") {
    openPlayer(seg[1] || "", params);
    return;
  }

  if (P.open && P.ctx?.fromTv) tvNavUsed = true;
  closePlayer();
  window.scrollTo(0, 0);

  if (!seg.length) {
    await renderHome();
    focusForTv();
    return;
  }
  if (seg[0] === "browse") {
    await renderBrowse(seg[1] || "movie", params);
    focusForTv();
    return;
  }
  if (seg[0] === "search") {
    const q = params.get("q") || "";
    if (!q && document.body.classList.contains("tv")) {
      openTvSearch("");
      return;
    }
    $("#searchInput").value = q;
    await renderSearch(q);
    focusForTv();
    return;
  }
  if (seg[0] === "title") {
    await renderTitle(seg[1] || "");
    focusForTv();
    return;
  }
  if (seg[0] === "mylist") {
    await renderMyList();
    focusForTv();
    return;
  }
  await renderHome();
  focusForTv();
}

window.addEventListener("hashchange", route);
window.addEventListener("scroll", () => {
  if (P.open) return;
  topbar.classList.toggle("solid", window.scrollY > 30);
});

$("#searchForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("#searchInput").value.trim();
  if (q) location.hash = `#/search?q=${encodeURIComponent(q)}`;
});
$("#topSearchBtn").addEventListener("click", () => {
  $("#searchForm").classList.toggle("open");
  $("#searchInput").focus();
});

/* display mode + TV rail + remote wiring */
const savedDisplay = LS.read(LS_DISPLAY, null);
setDisplayMode(savedDisplay === "tv" || (!savedDisplay && isSmartTvUa()) ? "tv" : "pc", { persist: false, focus: false });
deviceBtns.forEach((b) => b.addEventListener("click", () => setDisplayMode(b.dataset.mode)));
$("#sidePcBtn")?.addEventListener("click", () => {
  setDisplayMode("pc", { focus: false });
  deviceBtns.find((b) => b.dataset.mode === "pc")?.focus();
});
$("#sideSurprise")?.addEventListener("click", (e) => {
  e.preventDefault();
  surpriseMe();
});
$("#sideSearch")?.addEventListener("click", (e) => {
  e.preventDefault();
  openTvSearch("");
});
$("#side")?.addEventListener("click", (e) => {
  const a = e.target.closest("a");
  if (a && a.id !== "sideSearch") closeTvSearch(false);
});
$("#rem")?.querySelectorAll("[data-rem]").forEach((b) => {
  b.addEventListener("click", () => remoteAct(b.dataset.rem));
});

if (EMBED) {
  document.documentElement.classList.add("embed");
  document.body.classList.add("embed");
  const params = new URLSearchParams({ se: String(EMBED.se), ep: String(EMBED.ep) });
  const mb = new URLSearchParams(location.search).get("mb");
  if (mb) params.set("mb", mb);
  openPlayer(EMBED.slug, params);
} else {
  route();
}
