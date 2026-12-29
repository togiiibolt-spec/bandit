/**
 * Render / plain-Node entry for Bandit.
 *
 * Serves public/ statically and hands /tmdb/**, /api/** and /watch/** to the
 * same Workers-style fetch handler used on Cloudflare. Video bytes are piped
 * straight through with no buffering; Range headers and status 206 pass as-is.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import worker from "./src/index.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");
const PORT = Number(process.env.PORT || 4173);

if (!process.env.TMDB_API_KEY && !process.env.TMDB_ACCESS_TOKEN) {
  process.env.TMDB_API_KEY = "e82d9bc7d75fda06a3f4fecf141ddd59";
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".mpd": "application/dash+xml",
  ".ts": "video/mp2t",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function toRequest(req, url) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
  }
  const method = (req.method || "GET").toUpperCase();
  const init = { method, headers, redirect: "follow" };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req);
    init.duplex = "half";
  }
  return new Request(url, init);
}

function send(res, code, body, type = "text/plain; charset=utf-8") {
  res.writeHead(code, { "Content-Type": type });
  res.end(body);
}

function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/") rel = "/index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, "forbidden");

  fs.readFile(file, (err, buf) => {
    if (err) {
      if (!path.extname(rel)) {
        return fs.readFile(path.join(PUBLIC_DIR, "index.html"), (e2, html) =>
          e2 ? send(res, 404, "not found") : send(res, 200, html, MIME[".html"])
        );
      }
      return send(res, 404, "not found");
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    if ((req.method || "GET").toUpperCase() === "HEAD") return res.end();
    res.end(buf);
  });
}

async function handle(req, res) {
  let url;
  try {
    const proto = req.headers["x-forwarded-proto"] || "https";
    const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
    url = new URL(req.url || "/", `${proto}://${host}`);
  } catch {
    return send(res, 400, "bad request");
  }

  const p = url.pathname;
  const isApi =
    p.startsWith("/tmdb/") ||
    p.startsWith("/api/") ||
    p.startsWith("/watch/") ||
    p.startsWith("/dash/");
  if (!isApi) return serveStatic(req, res, url);

  try {
    const request = toRequest(req, url);
    const response = await worker.fetch(request, process.env);

    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      if (HOP_BY_HOP.has(key.toLowerCase())) return;
      res.setHeader(key, value);
    });

    if (request.method === "HEAD" || !response.body) {
      res.end();
      return;
    }

    const body = Readable.fromWeb(response.body);
    const destroy = () => {
      body.destroy();
      if (!res.writableEnded) res.destroy();
    };
    body.on("error", destroy);
    res.on("close", () => {
      if (!res.writableFinished) body.destroy();
    });
    body.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.setHeader("access-control-allow-origin", "*");
    }
    if (!res.writableEnded) {
      res.end(JSON.stringify({ error: err.message || "Internal error" }));
    }
  }
}

const server = http.createServer(handle);

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => {
    console.log(`Bandit listening on http://localhost:${PORT}`);
  });
}

export { server, handle };
export default handle;
