/**
 * Edge media segment proxy for Bandit adaptive streams (HLS/DASH).
 *
 * The Node serverless proxy is slow for multi-MB segments, while Vercel Edge
 * streams media quickly. The API server resolves the signed CDN target and
 * sends clients here:
 *
 *   GET /api/dash?u=<encoded https CDN url>&c=<encoded sign cookie>
 */

export const config = { runtime: "edge" };

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, Content-Type",
};

const ALLOWED_HOSTS = ["hakunaymatata.com", "aoneroom.com"];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
  });
}

export default async function handler(request) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }

  const url = new URL(request.url);
  const raw = url.searchParams.get("u");
  const cookie = url.searchParams.get("c") || "";
  if (!raw) return json({ error: "u is required" }, 400);

  let target;
  try {
    target = new URL(raw);
  } catch {
    return json({ error: "invalid url" }, 400);
  }
  if (target.protocol !== "https:") return json({ error: "https only" }, 400);
  const host = target.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    return json({ error: "host not allowed" }, 400);
  }

  const range = request.headers.get("range");
  const cdnHeaders = {};
  if (cookie) cdnHeaders.Cookie = cookie;
  if (range) cdnHeaders.Range = range;

  let upstream;
  try {
    upstream = await fetch(target.href, { headers: cdnHeaders, redirect: "follow" });
  } catch (err) {
    return json({ error: "CDN fetch failed", detail: String(err && err.message ? err.message : err) }, 502);
  }

  if (upstream.status !== 200 && upstream.status !== 206) {
    let body = "";
    try {
      body = (await upstream.text()).slice(0, 200);
    } catch {}
    return json({ error: `CDN returned ${upstream.status}`, detail: body }, 502);
  }

  const headers = new Headers(CORS);
  headers.set("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  const cl = upstream.headers.get("content-length");
  if (cl) headers.set("Content-Length", cl);
  const cr = upstream.headers.get("content-range");
  if (cr) headers.set("Content-Range", cr);

  if (request.method === "HEAD") {
    return new Response(null, { status: upstream.status, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}
