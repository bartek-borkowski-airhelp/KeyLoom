# KeyLoom

A spatial predictive-input instrument. You type into a buffer; a local LLM projects candidate
continuations as a navigable graph, and each visible node has a fixed hotkey that commits its
entire path in one keypress. The model never writes anything you didn't press a key for.

See `docs/DESIGN.md` for the decisions and what was rejected, and `CLAUDE.md` for the rules
that fall out of them.

## Current state

Milestone 1 (issue #1): the buffer streams a live continuation as inline ghost text. No graph,
no hotkeys yet — this slice exists to prove the inference contract and the streaming/abort
plumbing inside the app.

## Running it

**1. Start the model server.** `lms` is installed but not on `PATH`:

```bash
export PATH="$HOME/.lmstudio/bin:$PATH"
lms server start
lms load llama-3.2-1b --gpu max -y   # ~1-19s depending on cache
```

`llama-3.2-1b` must be the **base** (non-instruct) Q8_0 GGUF from
`mradermacher/Llama-3.2-1B-GGUF`. Instruct models answer text instead of continuing it, and
their RLHF-skewed distributions put forks in the wrong places (`docs/DESIGN.md` §5). The app
reports it in the status bar if the server answers with a different model than requested —
LM Studio substitutes silently rather than erroring.

**2. Start the dev server and open it chromeless:**

```bash
npm install
npm run dev
npm run app     # open -na "Google Chrome" --args --app=http://localhost:5173
```

`npm run app` opens a Chrome window with no tab strip, address bar or bookmarks — the reserved
chrome shortcuts still exist, but `⌥`-based bindings (which is all KeyLoom uses) are fully
interceptable. Plain `npm run dev` in a normal tab works identically for development.

### Why the model server is proxied

The app calls `/api/model/v1`, not `http://localhost:1234/v1`. LM Studio sends no
`Access-Control-Allow-Origin` header and answers the CORS preflight with a 400, so a browser
blocks every direct call from :5173 — even though `curl` and any Node script succeed, which
makes it look like the app is broken while the server "reports as working". `vite.config.ts`
proxies the request so it stays same-origin.

`lms server start --cors` is the alternative, but its own help text warns that it lets *any*
website you visit reach the server, so the proxy is the default. The proxy costs 2-4 ms and
streams through without buffering (measured: chunks arriving ~7 ms apart).

To point at a different backend, change `target` in `vite.config.ts`.

## Reading the status bar

`Warm (prefix cache hit)` with a **TTFT of 10-30 ms** is the healthy state, and the whole
design leans on it: committing a hop extends the prompt prefix, so the KV cache survives and a
hop costs ~13 ms rather than a full round trip. A warm request that suddenly costs ~100 ms
means something perturbed the prompt prefix. Treat prefix stability as a performance
invariant, not an optimisation.

Cold requests (first one after a load, or after editing mid-buffer) run 50-200 ms. That's
expected.

Per-token `top_logprobs` are parsed and available now — `window.keyloom.lastTokens` in devtools
— though nothing consumes them yet. They're the free fork skeleton the graph will be built
from: one request yields the greedy spine *and* the alternatives at every position along it.
Positions where top-1 drops below 0.6 are logged to the console as `forks`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Vite dev server on :5173 |
| `npm run app` | Opens the dev server in a chromeless Chrome window |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | Typecheck, then production bundle to `dist/` |

## Layout

```
vite.config.ts                 dev-server proxy to the model server (see CORS note above)
src/
  config.ts                    base URL, model id, decoding params — the only place they live
  prediction/
    PredictionSource.ts        the only module that knows HTTP or LM Studio exists
    types.ts                   tokens, alternatives, typed errors
  ui/
    BufferView.ts              textarea + mirror layer that renders ghost text at the caret
    StatusBar.ts               latency readout and error surface
  main.ts                      buffer → debounce → prediction → ghost text
```

If you touch `PredictionSource.ts`, read its header comment first. The endpoint and the message
role are both non-obvious, and getting either wrong fails silently rather than loudly.
