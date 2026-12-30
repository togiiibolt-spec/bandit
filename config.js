/* GitHub Pages build: API calls go through the Cloudflare Worker proxy. */
window.__BANDIT_API_BASE__ = "https://bandit.moviebox-stream-proxy.workers.dev";
/* Mirror API host if the Worker is unreachable (QUIC/CDN issues). */
window.__BANDIT_API_FALLBACKS__ = ["https://bandit-ten.vercel.app"];
/* Edge media proxy (proxies the MovieBox CDN with the right referer). */
window.__BANDIT_STREAM_BASE__ = "https://bandit-edge.vercel.app";
