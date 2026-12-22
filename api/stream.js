/**
 * /api/stream/:id — stream URL discovery on the EDGE runtime.
 *
 * Same egress as /watch on purpose: the play API hands back short-lived signed
 * media URLs, and mixing runtimes means the discovery request and the media
 * request come from different IPs. Keeping both on edge keeps them consistent.
 *
 * Rewrite (vercel.json):
 *   /api/stream/:id  ->  /api/stream?id=:id   (original query string is kept)
 */

import worker from "../src/index.js";

export const config = { runtime: "edge" };

export default function handler(request) {
  const incoming = new URL(request.url);
  const id = incoming.searchParams.get("id");
  if (!id) {
    return Response.json({ error: "id is required" }, { status: 400 });
  }

  const url = new URL(request.url);
  url.pathname = `/api/stream/${id}`;
  url.searchParams.delete("id");

  return worker.fetch(new Request(url, request));
}
