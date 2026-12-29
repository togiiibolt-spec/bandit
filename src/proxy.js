/**
 * Outbound HTTP CONNECT proxy transport for Node runtimes.
 *
 * MovieBox's signed mobile gateway rejects datacenter egress (Vercel / Cloudflare
 * answer 403/440 "ServiceNotAvailable"), while requests coming from consumer
 * networks pass. When direct fetch is blocked, tunnel the API call through a
 * short-lived public HTTP proxy. Only used as a fallback; direct fetch always
 * wins when it works.
 *
 * Uses process.getBuiltinModule (Node >= 22) so the same source file can be
 * bundled by Cloudflare Workers without resolving node:http / node:tls.
 */

const SEED_PROXIES = [
  "121.101.132.38:8090",
  "38.58.116.239:8080",
  "103.170.22.145:8080",
  "187.103.105.20:8085",
  "103.176.96.134:8082",
  "103.245.159.56:8080",
  "58.84.16.214:1231",
  "157.10.156.155:1111",
  "102.0.22.52:8080",
  "43.247.33.60:8080",
  "165.101.43.125:8080",
  "38.123.213.136:3128",
  "45.232.152.2:8080",
  "191.44.125.14:8080",
  "163.223.116.209:8080",
  "103.179.218.7:8080",
  "163.128.183.221:8818",
  "157.66.50.125:1111",
  "210.16.85.42:8080",
  "49.147.98.150:5050",
  "103.78.36.158:8080",
  "103.167.30.238:64999",
  "102.68.128.214:8080",
  "103.172.196.122:8080",
  "181.119.111.239:999",
];

const PROXY_LIST_SOURCES = [
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text&timeout=5000",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt",
  "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/all/data.txt",
  "https://proxylist.geonode.com/api/proxy-list?limit=200&page=1&sort_by=lastChecked&sort_type=desc&protocols=http",
];

function nodeHttp() {
  const p = globalThis.process;
  if (!p || typeof p.getBuiltinModule !== "function") return null;
  try {
    return {
      http: p.getBuiltinModule("node:http"),
      tls: p.getBuiltinModule("node:tls"),
      zlib: p.getBuiltinModule("node:zlib"),
    };
  } catch {
    return null;
  }
}

export function proxyTransportAvailable() {
  const mods = nodeHttp();
  return !!(mods && mods.http && mods.tls);
}

function decodeChunked(buf) {
  const out = [];
  let off = 0;
  while (off < buf.length) {
    const lineEnd = buf.indexOf("\r\n", off);
    if (lineEnd < 0) break;
    const sizeLine = buf.toString("latin1", off, lineEnd).split(";")[0].trim();
    const size = parseInt(sizeLine, 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = lineEnd + 2;
    out.push(buf.subarray(start, Math.min(start + size, buf.length)));
    off = start + size + 2;
  }
  return Buffer.concat(out);
}

/**
 * Perform one HTTP/HTTPS request through an HTTP CONNECT proxy.
 * Returns { status, headers: { get(name) }, text() } shaped like a Response.
 */
export async function fetchViaProxy(proxy, method, targetUrl, headers, body, timeoutMs = 8000, cancelBag = null) {
  const mods = nodeHttp();
  if (!mods || !mods.http || !mods.tls) throw new Error("proxy transport unavailable");
  const { http, tls, zlib } = mods;
  const BufferCtor = globalThis.Buffer;
  if (!BufferCtor) throw new Error("Buffer unavailable");

  const u = new URL(targetUrl);
  const targetHost = u.hostname;
  const targetPort = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  const sep = proxy.lastIndexOf(":");
  if (sep <= 0) throw new Error("bad proxy address");
  const proxyHost = proxy.slice(0, sep);
  const proxyPort = Number(proxy.slice(sep + 1));
  if (!proxyHost || !Number.isFinite(proxyPort)) throw new Error("bad proxy address");

  const bodyBuf = body ? BufferCtor.from(String(body), "utf8") : null;

  return new Promise((resolve, reject) => {
    let done = false;
    let connectReq = null;
    let socket = null;
    let tlsSock = null;
    const timer = setTimeout(() => finish(new Error("proxy timeout")), timeoutMs);

    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { connectReq?.destroy(); } catch {}
      try { tlsSock?.destroy(); } catch {}
      try { socket?.destroy(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };
    if (Array.isArray(cancelBag)) cancelBag.push(() => finish(new Error("cancelled")));

    try {
      connectReq = http.request({
        host: proxyHost,
        port: proxyPort,
        method: "CONNECT",
        path: `${targetHost}:${targetPort}`,
        headers: { Host: `${targetHost}:${targetPort}`, "User-Agent": "curl/8.0" },
      });
    } catch (err) {
      return finish(err);
    }

    connectReq.on("timeout", () => finish(new Error("proxy connect timeout")));
    connectReq.on("error", (err) => finish(err));
    connectReq.on("connect", (res, rawSocket) => {
      socket = rawSocket;
      if (res.statusCode !== 200) {
        return finish(new Error(`proxy CONNECT ${res.statusCode}`));
      }
      if (done) return;

      const onReady = () => {
        if (done) return;
        let raw = `${String(method || "GET").toUpperCase()} ${u.pathname}${u.search} HTTP/1.1\r\n`;
        const outHeaders = {};
        for (const [k, v] of Object.entries(headers || {})) {
          if (v === undefined || v === null) continue;
          outHeaders[k] = v;
        }
        outHeaders.Host = u.host;
        outHeaders.Connection = "close";
        outHeaders["Accept-Encoding"] = "identity";
        if (bodyBuf && bodyBuf.length) outHeaders["Content-Length"] = String(bodyBuf.length);
        for (const [k, v] of Object.entries(outHeaders)) raw += `${k}: ${v}\r\n`;
        raw += "\r\n";

        const chunks = [];
        let total = 0;
        tlsSock.on("data", (d) => {
          total += d.length;
          if (total > 8 * 1024 * 1024) return finish(new Error("proxy response too large"));
          chunks.push(d);
        });
        tlsSock.on("error", (err) => finish(err));
        tlsSock.on("end", () => {
          const buf = BufferCtor.concat(chunks);
          const headerEnd = buf.indexOf("\r\n\r\n");
          if (headerEnd < 0) return finish(new Error("malformed proxy response"));
          const head = buf.toString("latin1", 0, headerEnd).split("\r\n");
          const statusLine = head.shift() || "";
          const statusMatch = statusLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
          if (!statusMatch) return finish(new Error("bad status line"));
          const status = Number(statusMatch[1]);
          const hdrs = {};
          for (const line of head) {
            const idx = line.indexOf(":");
            if (idx <= 0) continue;
            const k = line.slice(0, idx).trim().toLowerCase();
            const v = line.slice(idx + 1).trim();
            hdrs[k] = hdrs[k] ? `${hdrs[k]}, ${v}` : v;
          }
          let payload = buf.subarray(headerEnd + 4);
          if (/\bchunked\b/i.test(hdrs["transfer-encoding"] || "")) {
            try {
              payload = decodeChunked(payload);
            } catch (err) {
              return finish(err);
            }
          }
          if (/\bgzip\b/i.test(hdrs["content-encoding"] || "") && zlib) {
            try {
              payload = zlib.gunzipSync(payload);
            } catch {}
          }
          const text = payload.toString("utf8");
          finish(null, {
            status,
            headers: {
              get(name) {
                const v = hdrs[String(name || "").toLowerCase()];
                return v === undefined ? null : v;
              },
            },
            text: async () => text,
          });
        });
        try {
          tlsSock.write(raw, "latin1");
          if (bodyBuf && bodyBuf.length) tlsSock.write(bodyBuf);
        } catch (err) {
          finish(err);
        }
      };

      if (u.protocol === "https:") {
        try {
          tlsSock = tls.connect(
            { socket, servername: targetHost, rejectUnauthorized: false },
            onReady
          );
          tlsSock.on("error", (err) => finish(err));
        } catch (err) {
          return finish(err);
        }
      } else {
        tlsSock = socket;
        onReady();
      }
    });
    connectReq.end();
  });
}

let listCache = { items: [], at: 0, pending: null };

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export async function getProxyCandidates() {
  const TTL = 8 * 60 * 1000;
  if (listCache.items.length > 50 && Date.now() - listCache.at < TTL) return listCache.items;
  if (listCache.pending) return listCache.pending;

  listCache.pending = (async () => {
    const found = new Set(SEED_PROXIES);
    await Promise.allSettled(
      PROXY_LIST_SOURCES.map(async (src) => {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 5000);
        try {
          const r = await fetch(src, { signal: ctl.signal, headers: { "User-Agent": "curl/8.0" } });
          if (!r.ok) return;
          const text = await r.text();
          for (const m of text.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})\b/g)) {
            const ip = m[1];
            if (/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) continue;
            found.add(`${ip}:${m[2]}`);
          }
        } catch {
          /* source unavailable */
        } finally {
          clearTimeout(t);
        }
      })
    );
    const seeds = shuffle([...SEED_PROXIES]);
    const rest = shuffle([...found].filter((p) => !SEED_PROXIES.includes(p)));
    listCache = { items: [...seeds, ...rest], at: Date.now(), pending: null };
    return listCache.items;
  })();

  try {
    return await listCache.pending;
  } catch {
    listCache.pending = null;
    return [...SEED_PROXIES];
  }
}
