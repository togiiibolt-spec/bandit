/**
 * /api/subtitle — subtitle proxy on the EDGE runtime.
 *
 * Same reason as /watch: the subtitle CDN sits behind the same IP rules as the
 * media CDN, so datacenter egress from the Node function is refused. Edge
 * egress is allowed. The heavy lifting (host allowlist + SRT -> WebVTT) stays
 * in src/index.js so the Cloudflare Worker gets it too.
 */

import worker from "../src/index.js";

export const config = { runtime: "edge" };

export default function handler(request) {
  const url = new URL(request.url);
  url.pathname = "/api/subtitle";
  return worker.fetch(new Request(url, request));
}
