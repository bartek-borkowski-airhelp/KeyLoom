import { defineConfig } from 'vite';

/**
 * The model server is proxied rather than called directly.
 *
 * LM Studio sends no `Access-Control-Allow-Origin` and answers the CORS preflight
 * with a 400, so a browser blocks every request from :5173 to :1234 — while `curl`
 * and Node, which don't enforce CORS, work fine. The failure surfaces as a bare
 * `TypeError` that looks exactly like the server being down.
 *
 * `lms server start --cors` also fixes it, but its own help text warns that it lets
 * *any* website you visit reach the server. Proxying keeps the request same-origin,
 * needs no flag the user has to remember, and costs about a millisecond.
 *
 * To point at a different backend (Ollama, `llama-server`), change `target` here —
 * `config.baseUrl` stays as it is.
 */
export default defineConfig({
  server: {
    proxy: {
      '/api/model': {
        target: 'http://localhost:1234',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/model/, ''),
        // Streaming must pass straight through — buffering the SSE response would
        // hide the token-by-token arrival the whole app is built on.
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            delete proxyRes.headers['content-encoding'];
          });
        },
      },
    },
  },
});
