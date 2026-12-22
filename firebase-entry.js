/**
 * Firebase Functions entry for Bandit.
 *
 * Hosting serves public/ statically and rewrites /tmdb/**, /api/** and
 * /watch/** here. The existing Workers-style fetch handler is reused verbatim:
 * we rebuild a standard Request, hand it to worker.fetch, then stream the
 * Response body straight back out so video bytes / Range handling are untouched.
 */

import { Readable } from "node:stream";
import { onRequest } from "firebase-functions/v2/https";
import worker from "./src/index.js";

if (!process.env.TMDB_API_KEY && !process.env.TMDB_ACCESS_TOKEN) {
  process.env.TMDB_API_KEY = "e82d9bc7d75fda06a3f4fecf141ddd59";
}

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

function toRequest(req) {
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const rawPath = req.originalUrl || req.url || "/";
  const url = rawPath.startsWith("http")
    ? new URL(rawPath)
    : new URL(`${proto}://${host}${rawPath}`);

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

async function handle(req, res) {
  try {
    const request = toRequest(req);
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

export const api = onRequest(
  {
    region: "us-central1",
    timeoutSeconds: 120,
    memory: "1GiB",
    concurrency: 40,
    invoker: "public",
  },
  handle
);
