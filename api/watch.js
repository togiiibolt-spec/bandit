/**
 * /watch/:id — video proxy on the EDGE runtime.
 *
 * Why edge and not the Node function: the media CDN (hakunaymatata.com et al.)
 * rejects datacenter IP ranges — the Node function egress (AWS iad1) gets
 * HTTP 426 "Forbidden" on the exact same signed URL that a residential IP
 * streams fine. Vercel's edge egress is allowed, so the proxy runs there.
 *
 * Rewrite (vercel.json):
 *   /watch/:id  ->  /api/watch?id=:id   (original query string is kept)
 *
 * The worker handler is reused verbatim: we rebuild the Workers-style URL and
 * hand it the incoming request so Range / HEAD / streaming behave identically.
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
  url.pathname = `/watch/${id}`;
  url.searchParams.delete("id");

  return worker.fetch(new Request(url, request));
}
