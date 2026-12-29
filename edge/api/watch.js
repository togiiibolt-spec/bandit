/**
 * Edge media proxy for Bandit.
 *
 * The MovieBox video CDN answers 426/427 to Node serverless egress, while
 * Vercel's Edge Runtime streams it fine. Resolve the stream URL from the
 * Bandit API, then pipe the CDN bytes (Range included) straight back.
 *
 *   GET /api/watch?subject_id=<numericId>&se=0&ep=0&resolution=480&detail_path=<optional>
 */

export const config = { runtime: "edge" };

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const API_ORIGIN = "https://bandit-ten.vercel.app";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, X-Stream-Resolution, X-Stream-Quality",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
  });
}

export default async function handler(request) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }

  const url = new URL(request.url);
  const subjectId = url.searchParams.get("subject_id") || url.searchParams.get("id");
  if (!subjectId) {
    return json({ error: "subject_id is required" }, 400);
  }
  const detailPath = url.searchParams.get("detail_path") || subjectId;
  const se = url.searchParams.get("se") || "0";
  const ep = url.searchParams.get("ep") || "0";
  const resolution = parseInt(url.searchParams.get("resolution") || "0", 10);

  // Keep this URL identical to the app's /api/stream call (no cache-buster)
  // so Vercel's CDN serves the resolved stream list to both in one cache hit.
  const apiParams = new URLSearchParams({
    detail_path: detailPath,
    se,
    ep,
  });
  const apiUrl = `${API_ORIGIN}/api/stream/${encodeURIComponent(subjectId)}?${apiParams.toString()}`;

  let apiRes;
  try {
    apiRes = await fetch(apiUrl, { headers: { accept: "application/json" }, cache: "no-store" });
  } catch (err) {
    return json({ error: "Stream lookup failed", detail: String(err && err.message ? err.message : err) }, 502);
  }
  if (!apiRes.ok) {
    let detail = "";
    try {
      detail = (await apiRes.text()).slice(0, 200);
    } catch {}
    return json({ error: `Stream lookup returned ${apiRes.status}`, detail }, apiRes.status === 404 ? 404 : 502);
  }

  let data;
  try {
    data = await apiRes.json();
  } catch {
    return json({ error: "Stream lookup returned invalid JSON" }, 502);
  }
  const sources = Array.isArray(data.sources) ? data.sources : [];
  if (!sources.length) return json({ error: "No streams found" }, 404);

  const playable = sources.filter((s) => s && s.kind !== "dash" && s.kind !== "hls");
  const pool = playable.length ? playable : sources;
  const ranked = [...pool].sort(
    (a, b) => (parseInt(b.resolution, 10) || 0) - (parseInt(a.resolution, 10) || 0)
  );
  let stream;
  if (resolution > 0) {
    stream =
      ranked.find((s) => parseInt(s.resolution, 10) === resolution) ||
      ranked.find((s) => (parseInt(s.resolution, 10) || 0) <= resolution) ||
      ranked[0];
  } else {
    stream = ranked[0];
  }
  if (!stream || !stream.url) return json({ error: "Stream URL is empty" }, 404);

  // The bcdn Tengine edge rejects browser-style headers with 428/429.
  // Bare request (only Range) gets 200/206.
  const range = request.headers.get("range");
  const cdnHeaders = {};
  if (stream.sign_cookie) cdnHeaders.Cookie = stream.sign_cookie;
  if (range) cdnHeaders.Range = range;

  let upstream;
  try {
    upstream = await fetch(stream.url, { headers: cdnHeaders, redirect: "follow" });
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
  headers.set("Content-Type", upstream.headers.get("content-type") || "video/mp4");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Stream-Resolution", `${parseInt(stream.resolution, 10) || 0}p`);
  const cl = upstream.headers.get("content-length");
  if (cl) headers.set("Content-Length", cl);
  const cr = upstream.headers.get("content-range");
  if (cr) headers.set("Content-Range", cr);

  if (request.method === "HEAD") {
    return new Response(null, { status: upstream.status, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}
