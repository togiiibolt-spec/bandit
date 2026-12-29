/**
 * MovieBox signed API client (mobile BFF protocol, app 4.0).
 *
 * Every gateway request carries a signed canonical string:
 *   METHOD\nAccept\nContent-Type\nContent-Length\ntimestamp\nbodyMD5\npath?sortedQuery
 * signed with HMAC-MD5 using the online gateway key (base64), formatted as
 *   <timestamp>|2|<base64 hmac>
 * Requests fail over across the host pool and refresh a guest token via
 * /wefeed-mobile-bff/user-api/visitor-login on 401/403.
 */

const HOST_POOL = [
  "https://api7.aoneroom.com",
  "https://apig.inmoviebox.com",
  "https://api6.aoneroom.com",
  "https://api5.aoneroom.com",
  "https://api4.aoneroom.com",
  "https://api4sg.aoneroom.com",
  "https://api3.aoneroom.com",
  "https://api6sg.aoneroom.com",
  "https://api.inmoviebox.com",
];

const GATEWAY_SECRET_ONLINE = "76iRl07s0xSN9jqmEWAt79EBJZulIQIsV64FZr2O";
const STOCK_CERT_SHA256 = "03d4b741632d136bc23e2de4c6adcdb7712f1980b619c183221801730bbd0410";
const BUILD_TAG_SALT = "oneroom";
const BODY_MAX = 102400;

const RETRY_STATUS = new Set([403, 406, 407, 429, 500, 502, 503, 504]);

import { getGuestToken } from "./token.js";
import { fetchViaProxy, getProxyCandidates, proxyTransportAvailable } from "./proxy.js";

/* ───────────────────────────── MD5 / HMAC ───────────────────────────── */

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;

const rol = (x, c) => ((x << c) | (x >>> (32 - c))) | 0;

function md5Bytes(msg) {
  const len = msg.length;
  const paddedLen = (((len + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(msg);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  const bitLen = len * 8;
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 4294967296) >>> 0, true);

  let a0 = 0x67452301 | 0;
  let b0 = 0xefcdab89 | 0;
  let c0 = 0x98badcfe | 0;
  let d0 = 0x10325476 | 0;
  const M = new Uint32Array(16);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let j = 0; j < 16; j++) M[j] = dv.getUint32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const tmp = D;
      D = C;
      C = B;
      const sum = (A + F + MD5_K[i] + M[g]) | 0;
      B = (B + rol(sum, MD5_S[i])) | 0;
      A = tmp;
    }
    a0 = (a0 + A) | 0;
    b0 = (b0 + B) | 0;
    c0 = (c0 + C) | 0;
    d0 = (d0 + D) | 0;
  }

  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setInt32(0, a0, true);
  odv.setInt32(4, b0, true);
  odv.setInt32(8, c0, true);
  odv.setInt32(12, d0, true);
  return out;
}

const te = new TextEncoder();

function toHex(bytes) {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

export function md5Hex(data) {
  const bytes = typeof data === "string" ? te.encode(data) : data;
  return toHex(md5Bytes(bytes));
}

function b64Encode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64Decode(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const HMAC_KEY = b64Decode(GATEWAY_SECRET_ONLINE);

function hmacMd5B64(msgBytes) {
  const block = 64;
  let key = HMAC_KEY;
  if (key.length > block) key = md5Bytes(key);
  const k = new Uint8Array(block);
  k.set(key);
  const inner = new Uint8Array(block + msgBytes.length);
  const outer = new Uint8Array(block + 16);
  for (let i = 0; i < block; i++) {
    inner[i] = k[i] ^ 0x36;
    outer[i] = k[i] ^ 0x5c;
  }
  inner.set(msgBytes, block);
  outer.set(md5Bytes(inner), block);
  return b64Encode(md5Bytes(outer));
}

/* ───────────────────────────── client state ───────────────────────────── */

function randHex(n) {
  let s = "";
  for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}

function randInt(max) {
  return Math.floor(Math.random() * max);
}

function randomClientInfo() {
  const androidVersions = [
    ["9", "PQ3A.190605.03081104"],
    ["10", "QP1A.191005.007.A3"],
    ["11", "RP1A.200720.011"],
    ["12", "S1B.220414.015"],
    ["13", "TQ2A.230405.003"],
  ];
  const devices = [
    ["23078RKD5C", "Redmi"],
    ["2201117TY", "Redmi"],
    ["2201117TG", "Redmi"],
    ["22101316G", "Redmi"],
    ["21121210G", "Redmi"],
    ["M2012K11AG", "Redmi"],
    ["M2007J20CG", "Redmi"],
  ];
  const versionCodes = [50020117, 50020118, 50020119, 50020120, 50020121];
  const networks = ["NETWORK_WIFI", "NETWORK_MOBILE"];
  const timezones = ["Asia/Kolkata", "Asia/Shanghai", "Asia/Tokyo", "America/New_York", "Europe/London"];

  const [osVersion, buildId] = androidVersions[randInt(androidVersions.length)];
  const [model, brand] = devices[randInt(devices.length)];
  const versionCode = versionCodes[randInt(versionCodes.length)];
  const gaid = `${randHex(8)}-${randHex(4)}-${randHex(4)}-${randHex(4)}-${randHex(12)}`;

  return {
    package_name: "com.community.oneroom",
    version_name: "4.0.01.0813.03",
    version_code: versionCode,
    os: "android",
    os_version: osVersion,
    install_ch: "ps",
    device_id: randHex(32),
    install_store: "ps",
    gaid,
    brand,
    model,
    system_language: "en",
    net: networks[randInt(networks.length)],
    region: "US",
    timezone: timezones[randInt(timezones.length)],
    sp_code: "40401",
    "X-Play-Mode": "2",
    _build_id: buildId,
  };
}

const IP_PREFIXES = [
  "103.241", "49.36", "117.195", "106.198", "122.162",
  "157.32", "182.70", "103.58", "27.60", "59.90",
];

const state = {
  clientInfo: randomClientInfo(),
  spoofedIp: `${IP_PREFIXES[randInt(IP_PREFIXES.length)]}.${1 + randInt(253)}.${1 + randInt(253)}`,
  activeHost: 0,
  token: "",
  userId: "",
  tokenAt: 0,
  loginPending: null,
  directBlockedUntil: 0,
};

const TOKEN_TTL = 30 * 60 * 1000;

function userAgent() {
  const ci = state.clientInfo;
  return (
    `com.community.oneroom/${ci.version_code} ` +
    `(Linux; U; Android ${ci.os_version}; en_US; ${ci.model}; Build/${ci._build_id}; Cronet/135.0.7012.3)`
  );
}

function generateClientToken() {
  const ts = String(Date.now());
  const rev = ts.split("").reverse().join("");
  return `${ts},${md5Hex(rev)}`;
}

function generateClientBuild(timestamp) {
  const rand = String(randInt(1000));
  const stamp = `${Math.floor(timestamp / 1000)}${String(timestamp % 1000).padStart(3, "0")}000${rand}`;
  const tag = md5Hex(`${STOCK_CERT_SHA256}${BUILD_TAG_SALT}${stamp}`);
  return `${stamp}.${tag}`;
}

function canonicalSig(method, urlStr, bodyStr, timestamp) {
  const u = new URL(urlStr);
  const pairs = [];
  u.searchParams.forEach((v, k) => pairs.push([k, v]));
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const resource = pairs.length
    ? `${u.pathname}?${pairs.map(([k, v]) => `${k}=${v}`).join("&")}`
    : u.pathname;

  const bodyBytes = bodyStr ? te.encode(bodyStr) : new Uint8Array(0);
  const bodyForMd5 = bodyBytes.slice(0, BODY_MAX);
  const bodyMd5 = bodyBytes.length ? toHex(md5Bytes(bodyForMd5)) : "";
  const contentLength = bodyBytes.length ? String(bodyBytes.length) : "";

  const canonical = [
    method.toUpperCase(),
    "application/json",
    "application/json;charset=UTF-8",
    contentLength,
    String(timestamp),
    bodyMd5,
    resource,
  ].join("\n");

  return `${timestamp}|2|${hmacMd5B64(te.encode(canonical))}`;
}

function buildHeaders(baseUrl, timestamp, token, extra) {
  const ts = String(timestamp);
  const build = generateClientBuild(timestamp);
  const ci = { ...state.clientInfo };
  delete ci._build_id;
  ci["X-Client-Build"] = build;
  const headers = {
    "User-Agent": userAgent(),
    Accept: "application/json",
    "X-M-Version": String(state.clientInfo.version_name || "4.0.01.0813.03"),
    Referer: `${baseUrl}/`,
    "X-Sign-Version": "2.0",
    "X-Client-Token": generateClientToken(),
    "X-Client-Build": build,
    "X-Client-Info": JSON.stringify(ci),
    "X-Client-Status": "0",
    "X-Play-Mode": "2",
    "X-Forwarded-For": state.spoofedIp,
    appid: "4U01pxRu278GqCZKY9",
    region: "IN",
    lang: "en",
    os: "android",
    "X-Timestamp": ts,
    "Content-Type": "application/json;charset=UTF-8",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (extra) Object.assign(headers, extra);
  return headers;
}

function captureXUser(res) {
  let xu = null;
  try {
    xu = res.headers.get("x-user");
  } catch {
    return;
  }
  if (!xu) return;
  try {
    const j = JSON.parse(xu);
    if (j && j.token) {
      state.token = String(j.token);
      state.userId = String(j.userId || j.uid || state.userId || "");
      state.tokenAt = Date.now();
    }
  } catch {
    /* ignore malformed x-user */
  }
}

async function sendToHost(baseUrl, method, endpoint, params, bodyStr, timeoutMs, extraHeaders) {
  let activeEndpoint = endpoint;
  let base = new URL(baseUrl);
  const reqParams = { ...params };
  if (!("host" in reqParams)) reqParams.host = base.host;

  const buildUrl = (ep) => {
    const u = new URL(ep, baseUrl);
    const keys = Object.keys(reqParams).sort();
    for (const k of keys) u.searchParams.set(k, String(reqParams[k]));
    return u.toString();
  };

  const doFetch = async (ep) => {
    const url = buildUrl(ep);
    const timestamp = Date.now();
    const headers = buildHeaders(baseUrl, timestamp, state.token, extraHeaders);
    headers["x-tr-signature"] = canonicalSig(method, url, bodyStr, timestamp);
    if (bodyStr) headers["Content-Length"] = String(te.encode(bodyStr).length);
    const init = {
      method,
      headers,
      body: bodyStr && method !== "GET" && method !== "HEAD" ? bodyStr : undefined,
      redirect: "manual",
    };
    const res = await fetch(url, init);
    captureXUser(res);
    return res;
  };

  let res = await doFetch(activeEndpoint);
  if (res.status === 404) {
    const alt = activeEndpoint.includes("/wefeed-mobile-bff")
      ? activeEndpoint.replace("/wefeed-mobile-bff", "")
      : `/wefeed-mobile-bff${activeEndpoint}`;
    if (alt && alt !== activeEndpoint) {
      res = await doFetch(alt);
      activeEndpoint = alt;
    }
  }
  return res;
}

async function parseResponse(res) {
  if (!res) return { code: 500, msg: "All hosts exhausted", data: null };
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    if (text.trim().toLowerCase() === "ok") return { code: 0, msg: "ok", data: {} };
    return { code: 1, msg: `Server Error: ${text.slice(0, 120)}`, data: null };
  }
}

/* ─────────────────── outbound proxy fallback (cloud egress) ─────────────────── */

const PROXY_HOST = "https://apig.inmoviebox.com";
const PROXY_POOL_TTL = 5 * 60 * 1000;
const PROXY_DEAD_TTL = 90 * 1000;
const proxyState = {
  hosts: [],
  dead: new Map(),
  finding: null,
  stats: { discovers: 0, tested: 0, hits: 0, lastDiscoverMs: 0, requests: 0, requestFails: 0, lastRequestMs: 0 },
};

function proxyLoginProbe(addr, timeoutMs = 6000) {
  const url = `${PROXY_HOST}/wefeed-mobile-bff/user-api/visitor-login?host=apig.inmoviebox.com`;
  const timestamp = Date.now();
  const headers = buildHeaders(PROXY_HOST, timestamp, "", null);
  headers["x-tr-signature"] = canonicalSig("POST", url, "{}", timestamp);
  return fetchViaProxy(addr, "POST", url, headers, "{}", timeoutMs).then(async (res) => {
    if (res.status !== 200) return null;
    let body;
    try {
      body = JSON.parse(await res.text());
    } catch {
      return null;
    }
    if (!body || body.code !== 0) return null;
    return {
      token: body.data?.token ? String(body.data.token) : "",
      userId: String(body.data?.userId || ""),
    };
  });
}

async function discoverProxyHosts(want = 4, budgetMs = 10000) {
  const all = await getProxyCandidates();
  const shuffled = [...all];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const started = Date.now();
  const found = [];
  let idx = 0;
  let stop = false;
  let tested = 0;
  proxyState.stats.discovers++;
  const worker = async () => {
    while (!stop && idx < shuffled.length && Date.now() - started < budgetMs) {
      const addr = shuffled[idx++];
      if ((proxyState.dead.get(addr) || 0) > Date.now()) continue;
      tested++;
      let hit = null;
      try {
        hit = await proxyLoginProbe(addr, 4000);
      } catch {
        hit = null;
      }
      if (hit) {
        // Accept on the first successful signed login; real traffic races the
        // whole batch and drops any proxy that fails afterwards.
        found.push({
          addr,
          token: hit.token,
          userId: hit.userId,
          at: Date.now(),
        });
        if (found.length >= want) stop = true;
      }
    }
  };
  await Promise.all(Array.from({ length: 100 }, worker));
  proxyState.stats.tested += tested;
  proxyState.stats.hits += found.length;
  proxyState.stats.lastDiscoverMs = Date.now() - started;
  return found;
}

async function getWorkingProxy() {
  if (!proxyTransportAvailable()) return null;
  const now = Date.now();
  proxyState.hosts = proxyState.hosts.filter(
    (h) => (proxyState.dead.get(h.addr) || 0) <= now && now - h.at < PROXY_POOL_TTL
  );
  if (proxyState.hosts.length) return proxyState.hosts[0].addr;

  if (!proxyState.finding) {
    proxyState.finding = discoverProxyHosts(4, 10000).finally(() => {
      proxyState.finding = null;
    });
  }
  const found = await proxyState.finding;
  for (const f of found) {
    if (!proxyState.hosts.some((h) => h.addr === f.addr)) {
      proxyState.hosts.push({ addr: f.addr, at: Date.now(), token: f.token, userId: f.userId });
    }
    if (f.token && (!state.token || Date.now() - state.tokenAt > TOKEN_TTL / 2)) {
      state.token = f.token;
      state.userId = f.userId || state.userId;
      state.tokenAt = Date.now();
    }
  }
  return proxyState.hosts[0]?.addr || null;
}

function dropProxy(addr) {
  proxyState.dead.set(addr, Date.now() + PROXY_DEAD_TTL);
  proxyState.hosts = proxyState.hosts.filter((h) => h.addr !== addr);
}

async function sendViaProxy(addr, baseUrl, method, endpoint, params, bodyStr, timeoutMs, extraHeaders) {
  const base = new URL(baseUrl);
  const reqParams = { ...params };
  if (!("host" in reqParams)) reqParams.host = base.host;
  const u = new URL(endpoint, baseUrl);
  for (const k of Object.keys(reqParams).sort()) u.searchParams.set(k, String(reqParams[k]));
  const url = u.toString();
  const timestamp = Date.now();
  const headers = buildHeaders(baseUrl, timestamp, state.token, extraHeaders);
  headers["x-tr-signature"] = canonicalSig(method, url, bodyStr, timestamp);
  const res = await fetchViaProxy(
    addr,
    method,
    url,
    headers,
    method === "GET" || method === "HEAD" ? "" : bodyStr,
    Math.min(timeoutMs || 9000, 9000)
  );
  captureXUser(res);
  return res;
}

function noteProxyFail(reason) {
  const s = proxyState.stats;
  if (!Array.isArray(s.reasons)) s.reasons = [];
  s.reasons.push(String(reason).slice(0, 60));
  if (s.reasons.length > 12) s.reasons.shift();
}

function tryProxyOnce(addr, baseUrl, method, endpoint, params, bodyStr, timeoutMs, extraHeaders) {
  return sendViaProxy(addr, baseUrl, method, endpoint, params, bodyStr, timeoutMs, extraHeaders).then(
    async (res) => {
      if (res.status === 440 || res.status >= 500) {
        noteProxyFail(`status ${res.status}`);
        dropProxy(addr);
        return null;
      }
      if (res.status === 403) {
        const text = await res.text();
        if (/not available in current region|ServiceNotAvailable/i.test(text)) {
          noteProxyFail("region 403");
          dropProxy(addr);
          return null;
        }
        return { status: res.status, headers: res.headers, text: async () => text, _proxyAddr: addr };
      }
      res._proxyAddr = addr;
      return res;
    },
    (err) => {
      noteProxyFail(err && err.message ? err.message : "proxy error");
      dropProxy(addr);
      return null;
    }
  );
}

async function proxyRequest(method, endpoint, params, bodyStr, timeoutMs, extraHeaders) {
  if (!proxyTransportAvailable()) return null;
  const reqStarted = Date.now();
  proxyState.stats.requests++;
  const baseUrl =
    endpoint.includes("play-info") || endpoint.includes("resource")
      ? HOST_POOL[1] || PROXY_HOST
      : PROXY_HOST;
  const deadline = Date.now() + Math.min((timeoutMs || 9000) + 8000, 18000);
  let round = 0;
  while (round < 3 && Date.now() < deadline) {
    round++;
    let addrs = proxyState.hosts
      .map((h) => h.addr)
      .filter((a) => (proxyState.dead.get(a) || 0) <= Date.now());
    if (!addrs.length) {
      const first = await getWorkingProxy();
      if (!first) return null;
      addrs = proxyState.hosts.map((h) => h.addr);
    }
    const batch = addrs.slice(0, 4);
    const winner = await new Promise((resolve) => {
      let pending = batch.length;
      let settled = false;
      for (const addr of batch) {
        tryProxyOnce(addr, baseUrl, method, endpoint, params, bodyStr, timeoutMs, extraHeaders)
          .then((res) => {
            if (res && !settled) {
              settled = true;
              resolve(res);
            }
          })
          .finally(() => {
            pending--;
            if (pending === 0 && !settled) resolve(null);
          });
      }
    });
    if (winner) {
      proxyState.stats.lastRequestMs = Date.now() - reqStarted;
      const used = winner._proxyAddr;
      if (used) {
        const hit = proxyState.hosts.find((h) => h.addr === used);
        if (hit) {
          proxyState.hosts = [hit, ...proxyState.hosts.filter((h) => h.addr !== used)];
        }
      }
      return winner;
    }
  }
  proxyState.stats.requestFails++;
  proxyState.stats.lastRequestMs = Date.now() - reqStarted;
  return null;
}

export async function guestLogin(force = false, env = null) {
  if (!force && state.token && Date.now() - state.tokenAt < TOKEN_TTL) return state.token;
  if (state.loginPending) return state.loginPending;

  state.loginPending = (async () => {
    try {
      const body = "{}";
      if (!(state.directBlockedUntil > Date.now())) {
        for (let offset = 0; offset < HOST_POOL.length; offset++) {
          const idx = (state.activeHost + offset) % HOST_POOL.length;
          const baseUrl = HOST_POOL[idx];
          try {
            const res = await sendToHost(
              baseUrl,
              "POST",
              "/wefeed-mobile-bff/user-api/visitor-login",
              {},
              body,
              15000,
              null
            );
            if (res.status === 440) {
              state.directBlockedUntil = Date.now() + 5 * 60 * 1000;
              break;
            }
            if (RETRY_STATUS.has(res.status) && res.status !== 403) continue;
            const data = await parseResponse(res);
            const d = data?.data || {};
            if (data && data.code === 0 && d.token) {
              state.token = String(d.token);
              state.userId = String(d.userId || d.uid || "");
              state.tokenAt = Date.now();
              state.activeHost = idx;
              return state.token;
            }
          } catch {
            /* try next host */
          }
        }
      }
    } finally {
      state.loginPending = null;
    }

    // Datacenter egress (Vercel/Cloudflare) is refused by visitor-login
    // (403/440 region blocks). Tunnel the login through an outbound proxy.
    try {
      // Discovery probes visitor-login through each candidate, so a working
      // proxy already hands us a fresh guest token without another round trip.
      await getWorkingProxy();
      if (state.token && Date.now() - state.tokenAt < TOKEN_TTL) return state.token;
      const res = await proxyRequest(
        "POST",
        "/wefeed-mobile-bff/user-api/visitor-login",
        {},
        "{}",
        12000,
        null
      );
      if (res && res.status === 200) {
        const data = await parseResponse(res);
        const d = data?.data || {};
        if (data && data.code === 0 && d.token) {
          state.token = String(d.token);
          state.userId = String(d.userId || d.uid || "");
          state.tokenAt = Date.now();
          return state.token;
        }
      }
    } catch {
      /* proxy fallback unavailable */
    }

    // Last resort: the public H5 home endpoint still mints a guest bearer.
    try {
      const h5Token = await getGuestToken(env || undefined, true);
      if (h5Token) {
        state.token = String(h5Token);
        state.tokenAt = Date.now();
        return state.token;
      }
    } catch {
      /* no fallback token */
    }
    return state.token;
  })();

  return state.loginPending;
}

export async function mbRequest(method, endpoint, params = {}, data = null, opts = {}) {
  const bodyStr = data !== null && data !== undefined ? JSON.stringify(data) : "";
  const extraHeaders = opts.headers || null;
  const timeoutMs = opts.timeout || 20000;

  if (!opts.noAuth) {
    const envToken = String((opts.env && opts.env.MB_TOKEN) || "").trim();
    if (!state.token && envToken) {
      state.token = envToken;
      state.tokenAt = Date.now();
    }
    if (!state.token) await guestLogin(true, opts.env);
  }

  let lastRes = null;
  const directBlocked = state.directBlockedUntil > Date.now();
  if (!directBlocked) {
    const start = state.activeHost;
    for (let offset = 0; offset < HOST_POOL.length; offset++) {
      const idx = (start + offset) % HOST_POOL.length;
      const baseUrl = HOST_POOL[idx];
      try {
        const res = await sendToHost(baseUrl, method, endpoint, params, bodyStr, timeoutMs, extraHeaders);
        lastRes = res;
        if (res.status === 440) {
          // Datacenter egress refused for the whole host pool; switch to proxy.
          state.directBlockedUntil = Date.now() + 5 * 60 * 1000;
          break;
        }
        if (res.status === 429) {
          const ra = res.headers.get("retry-after");
          if (ra && /^\d+$/.test(ra)) await new Promise((r) => setTimeout(r, Math.min(Number(ra), 1500)));
        }
        if (RETRY_STATUS.has(res.status)) continue;
        state.activeHost = idx;
        break;
      } catch {
        /* next host */
      }
    }
  }

  const needProxy =
    directBlocked ||
    !lastRes ||
    lastRes.status === 440 ||
    lastRes.status === 429 ||
    lastRes.status >= 500;
  if (needProxy) {
    try {
      const pres = await proxyRequest(method, endpoint, params, bodyStr, timeoutMs, extraHeaders);
      if (pres) lastRes = pres;
    } catch {
      /* keep direct result */
    }
  }

  if (lastRes && (lastRes.status === 401 || lastRes.status === 403) && !opts._retried && !endpoint.includes("visitor-login")) {
    const tok = await guestLogin(true, opts.env);
    if (tok) {
      opts._retried = true;
      return mbRequest(method, endpoint, params, data, opts);
    }
  }

  const body = await parseResponse(lastRes);
  if (body && typeof body === "object") body._status = lastRes ? lastRes.status : 0;
  return body;
}

/* ───────────────────────────── endpoint helpers ───────────────────────────── */

const searchCache = new Map();
const searchPending = new Map();
const SEARCH_CACHE_TTL = 15 * 60 * 1000;

export async function mbSearchMobileResult(keyword, page = 1, perPage = 20, subjectType = 0, env) {
  const kw = String(keyword || "").trim();
  if (!kw) return { ok: false, items: [], code: 400, message: "empty keyword" };
  const safePerPage = Math.min(20, Math.max(1, parseInt(perPage, 10) || 20));
  perPage = safePerPage;
  const cacheKey = `${subjectType}|${page}|${perPage}|${kw.toLowerCase()}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL) {
    return { ok: true, items: cached.items, code: 0, message: "ok" };
  }
  if (searchPending.has(cacheKey)) return searchPending.get(cacheKey);

  const job = (async () => {
    const payload = {
      keyword: kw,
      page,
      perPage,
      pageSize: perPage,
      subjectType,
      type: subjectType,
      q: kw,
    };
    const res = await mbRequest("POST", "/wefeed-mobile-bff/subject-api/search/v2", {}, payload, { env });
    const code = res && typeof res === "object" ? Number(res.code ?? 1) : 1;
    if (!res || code !== 0) {
      return {
        ok: false,
        items: [],
        code,
        message: String(res?.message || res?.msg || res?.reason || "search failed"),
        limited: /limit/i.test(String(res?.reason || res?.message || res?.msg || "")),
      };
    }
    const results = res.data?.results || [];
    const out = [];
    for (const r of results) {
      for (const s of r?.subjects || []) {
        if (s?.subjectId) out.push(s);
      }
    }
    searchCache.set(cacheKey, { at: Date.now(), items: out });
    return { ok: true, items: out, code: 0, message: "ok" };
  })();

  searchPending.set(cacheKey, job);
  try {
    return await job;
  } finally {
    searchPending.delete(cacheKey);
  }
}

export async function mbSearchMobile(keyword, page = 1, perPage = 20, subjectType = 0, env) {
  const res = await mbSearchMobileResult(keyword, page, perPage, subjectType, env).catch(() => ({ ok: false, items: [] }));
  return res.items || [];
}

const detailCache = new Map();
const DETAIL_CACHE_TTL = 5 * 60 * 1000;

export async function mbDetail(subjectId, env) {
  const key = String(subjectId || "");
  const hit = detailCache.get(key);
  if (hit && Date.now() - hit.at < DETAIL_CACHE_TTL) return hit.value;
  const res = await mbRequest(
    "GET",
    "/wefeed-mobile-bff/subject-api/get",
    { subjectId: key },
    null,
    { env }
  );
  if (res && res.code === 0 && res.data) {
    // A detail payload with no dubs is usually a partial proxy response;
    // don't cache it or the audio selector loses every non-original version.
    if (Array.isArray(res.data.dubs) && res.data.dubs.length) {
      detailCache.set(key, { at: Date.now(), value: res.data });
      if (detailCache.size > 200) {
        const oldest = [...detailCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) detailCache.delete(oldest[0]);
      }
    }
    return res.data;
  }
  return null;
}

export async function mbSeasonInfo(subjectId, env) {
  const res = await mbRequest(
    "GET",
    "/wefeed-mobile-bff/subject-api/season-info",
    { subjectId: String(subjectId) },
    null,
    { env }
  );
  return res && res.code === 0 ? res.data || {} : null;
}

export async function mbPlayInfoV2(subjectId, se = 0, ep = 0, env) {
  const params = { subjectId: String(subjectId) };
  if (se > 0) params.se = se;
  if (ep > 0) params.ep = ep;
  const res = await mbRequest("GET", "/wefeed-mobile-bff/subject-api/play-info/v2", params, null, {
    env,
    headers: {
      "User-Agent": "MovieBox/4.0.02 (Android 14; Pixel 6)",
      "X-M-Version": "4.0.02",
    },
  });
  return res && res.code === 0 ? res.data || {} : {};
}

export async function mbResourcesV2(subjectId, se = 0, ep = 0, resolution = 480, env) {
  const params = {
    subjectId: String(subjectId),
    page: 1,
    perPage: 20,
    all: 0,
    startPosition: 1,
    endPosition: 1,
    pagerMode: 2,
    resolution,
    isVip: "true",
  };
  if (se > 0 || ep > 0) {
    params.se = se;
    params.epFrom = ep;
    params.epTo = ep;
  }
  const res = await mbRequest("GET", "/wefeed-mobile-bff/subject-api/resource/v2", params, null, { env });
  return res && res.code === 0 ? res.data || {} : {};
}

export async function mbCaptions(subjectId, streamId, env) {
  if (!streamId) return [];
  const res = await mbRequest(
    "GET",
    "/wefeed-mobile-bff/subject-api/get-stream-captions",
    { subjectId: String(subjectId), streamId: String(streamId) },
    null,
    { env }
  );
  const data = res && res.code === 0 ? res.data || {} : {};
  return data.extCaptions || data.captions || data.subtitles || [];
}

export function mbHostPool() {
  return HOST_POOL;
}

export const __test = { buildHeaders, canonicalSig, state, proxyRequest, getWorkingProxy, sendViaProxy, proxyState };

export async function mbDebug(env) {
  const out = {
    node: typeof process !== "undefined" ? process.version : null,
    vercel: typeof process !== "undefined" ? process.env?.VERCEL || null : null,
    activeHost: HOST_POOL[state.activeHost],
    tokenLen: state.token.length,
  };
  const raw = [];
  for (const base of HOST_POOL) {
    try {
      const r = await sendToHost(base, "POST", "/wefeed-mobile-bff/user-api/visitor-login", {}, "{}", 15000, null);
      const text = await r.text();
      raw.push({ base, status: r.status, body: text.slice(0, 300) });
    } catch (e) {
      raw.push({ base, err: String(e && e.message ? e.message : e) });
    }
  }
  out.rawLogins = raw;
  const login = await guestLogin(true).catch((e) => String(e));
  out.afterTokenLen = state.token.length;
  out.loginResult = typeof login === "string" ? `${login.length} chars` : String(login);
  out.proxyAvailable = proxyTransportAvailable();
  try {
    const addr = await getWorkingProxy();
    out.workingProxy = addr || null;
    out.proxyStats = { ...proxyState.stats };
    if (addr) {
      const pres = await sendViaProxy(
        addr,
        HOST_POOL[1] || PROXY_HOST,
        "GET",
        "/wefeed-mobile-bff/subject-api/play-info/v2",
        { subjectId: "7148079028095045304" },
        "",
        12000,
        null
      );
      out.proxyPlayInfoStatus = pres.status;
      out.proxyPlayInfo = (await pres.text()).slice(0, 260);
    }
  } catch (e) {
    out.proxyErr = String(e && e.message ? e.message : e);
  }
  const det = await mbRequest("GET", "/wefeed-mobile-bff/subject-api/get", { subjectId: "7148079028095045304" }, null, { env }).catch((e) => ({ err: String(e) }));
  out.detail = det;
  return out;
}
