/**
 * /api/img — poster/image proxy on the EDGE runtime.
 *
 * Keeps the poster grid alive when the image CDN refuses direct browser loads
 * (HTTP/2 failures, hotlink checks) and lets the results cache at the edge.
 */

import worker from "../src/index.js";

export const config = { runtime: "edge" };

export default function handler(request) {
  const url = new URL(request.url);
  url.pathname = "/api/img";
  return worker.fetch(new Request(url, request));
}
