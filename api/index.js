/**
 * Vercel entry point — Node.js runtime adapter.
 *
 * src/index.js is written against the Workers/Web API (Request/Response,
 * ReadableStream). This adapter rebuilds a standard Request from Vercel's
 * IncomingMessage, hands it to the shared handler, then pipes the streaming
 * Response body straight back out over the raw node response.
 *
 * No buffering: video bytes flow through untouched, Range headers included.
 */

import { Readable } from "node:stream";
import worker from "../src/index.js";

// Vercel plan limits: Hobby 60s, Pro 300s. Streaming responses are exempt
// from the 4.5 MB body cap, so this only controls the max wall clock.
export const config = { maxDuration: 60 };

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
  const rawPath = req.url || "/";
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

export default async function handler(req, res) {
  try {
    const request = toRequest(req);
    const response = await worker.fetch(request, process.env);

    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      if (HOP_BY_HOP.has(key.toLowerCase())) return;
      res.setHeader(key, value);
    });

    // HEAD requests and empty bodies never get a stream attached.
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
