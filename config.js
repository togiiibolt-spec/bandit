/* GitHub Pages build: primary API is the Vercel deployment. */
window.__BANDIT_API_BASE__ = "https://bandit-ten.vercel.app";
/* Fallback mirror if the primary host is unreachable. */
window.__BANDIT_API_FALLBACKS__ = ["https://bandit.moviebox-stream-proxy.workers.dev"];
/* Edge media proxy (proxies the MovieBox CDN with the right referer). */
window.__BANDIT_STREAM_BASE__ = "https://bandit-edge.vercel.app";