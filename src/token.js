/**
 * MovieBox guest bearer token.
 *
 * MovieBox mints a fresh anonymous guest token on every call to the public
 * home endpoint (set-cookie: token=... / x-user: {"token":...}) and the
 * hardcoded tokens expire or hit RESOURCE_EXHAUSTED (429). Fetch and cache
 * one per isolate, and refresh on demand when the API rejects it.
 */

const TOKEN_HOST = "https://moviebox.ph";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const TTL = 30 * 60 * 1000;
const cache = { token: "", at: 0, pending: null };
let lastFixed = "";

function parseToken(res) {
  const xu = res.headers.get("x-user") || "";
  if (xu) {
    try {
      const j = JSON.parse(xu);
      if (j && j.token) return String(j.token);
    } catch {
      /* ignore malformed header */
    }
  }
  const sc = res.headers.get("set-cookie") || "";
  const m = sc.match(/token=([^;]+)/);
  return m ? m[1] : "";
}

export async function getGuestToken(env, force = false) {
  const fixed = String((env && env.MB_TOKEN) || (globalThis.process?.env || {}).MB_TOKEN || "").trim();
  if (fixed) return fixed;

  if (!force && cache.token && Date.now() - cache.at < TTL) return cache.token;
  if (cache.pending) return cache.pending;

  cache.pending = (async () => {
    try {
      const res = await fetch(`${TOKEN_HOST}/wefeed-h5api-bff/home?host=moviebox.ph`, {
        headers: { "User-Agent": UA, accept: "application/json" },
      });
      const tok = res.ok ? parseToken(res) : "";
      if (tok) {
        cache.token = tok;
        cache.at = Date.now();
      }
      return cache.token;
    } catch {
      return cache.token;
    } finally {
      cache.pending = null;
    }
  })();

  const tok = await cache.pending;
  lastFixed = tok || lastFixed;
  return tok;
}

export function cachedGuestToken() {
  if (cache.token && Date.now() - cache.at < TTL) return cache.token;
  return lastFixed || "";
}
