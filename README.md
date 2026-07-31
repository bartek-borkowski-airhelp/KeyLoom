# KeyLoom

A spatial predictive-input instrument. You type into a buffer; a local LLM projects candidate
continuations as a navigable graph, and each visible node has a fixed hotkey that commits its
entire path in one keypress. The model never writes anything you didn't press a key for.

See `docs/DESIGN.md` for the decisions and what was rejected, and `CLAUDE.md` for the rules
that fall out of them.

## Current state

Milestones 1–3 and 5 (issues #1, #2, #3, #5): the whole instrument, across four columns. Type,
and twelve slots fill in to the right of the buffer, each with a live hotkey. Press one and
everything on the path to it commits at once.

```
                     ⌥Y             ⌥U             ⌥I            ⌥O
                  ┌──────────────┬──────────────┬──────────────┬──────────────┐
                  │ by 30        │ . I had      │ mechanical   │ The pilot    │  ▲ reach up
                  │ minutes.     │              │ issue.       │ had to       │
                  ├──────────────┼──────────────┼──────────────┼──────────────┤
 The flight was ──│ for 2 hours  │ due to a     │ technical    │ We were      │  ◀ home row
     for 2 hours  │              │              │ issue.       │ able to      │    = greedy
   (ghost, = ⌥H)  ├──────────────┼──────────────┼──────────────┼──────────────┤
                  │ due to a     │ and the crew │              │ I had to     │  ▼ reach down
                  └──────────────┴──────────────┴──────────────┴──────────────┘
                     ⌥H / ⌥N        ⌥J / ⌥M        ⌥K / ⌥,        ⌥L / ⌥.
```

**A column is one hop, and a row is a phrasing of that hop.** Every cell in a column continues
the *home-row* cell to its left, so depth is sequence rather than fan-out, and a key commits the
whole path to its node: `⌥H` inserts `for 2 hours`, `⌥J` inserts `for 2 hours due to a`, and
`⌥I` inserts `for 2 hours due to a mechanical issue.` — twelve words of text for one keypress,
none of it written without one.

A cell shows only its own hop, because the rest of the path is the cells to its left. Reading
before pressing is the accepted cost of committing whole paths, and adjacency is what makes it
cheap — the SVG edges that make a row's differing paths unambiguous are #7.

Slots are positional: a key always means the same place in the grid, never a particular phrase,
and an empty slot (`⌥,` above) stays empty rather than being back-filled.

`⌥⌫` reverses your last action, whichever kind it was: a whole commit however many phrases it
inserted, or a single typed character. Both go on one ordered stack, so an interleaved run of
typing and hopping unwinds in the order you actually did it, and a hop still comes back whole
from under text typed after it. Undoing also puts the graph that accompanied that state back
from cache rather than regenerating it — the same argument re-rooting rests on, pointed
backwards — so the graph is back under your fingers immediately, and pressable. Whether that
also saves the model request depends on what was cached: a finished graph for exactly this
prefix costs nothing, while one that was still streaming, or one typing had steered here from a
shorter prefix, comes back pressable with a refinement running behind it. Plain `⌫` still
deletes one character.

Typing steers the graph rather than dismissing it. Type `d` and the `delayed` branch survives
instantly, with no round trip — it still prefix-matches — while the ones that don't disappear:

```
 The flight was d          ┌─────────────────────┐
              elayed…      │ ⌥Y                  │   ← "diverted" no longer matches;
        (ghost, = ⌥H)      ├─────────────────────┤     its slot stays empty
                           │ ⌥H  delayed for 2   │   ← "d" dimmed: you already typed it
                           ├─────────────────────┤
                           │ ⌥N                  │
                           └─────────────────────┘
```

`⌥H` now commits `elayed for 2 hours` — the remainder only, and `⌥J` the remainder of its whole
path. The regeneration for the new prefix runs behind all this and swaps in when it lands, so the
graph never blinks empty while a branch still matches.

The grid fills in priority order rather than all at once: the window request paints the home
row, then each off-row slot lights the moment its own phrase lands, shallowest column first.
Cold, that is 8 serialized requests and ~1.2 s to fill, with the first four slots pressable at
~240 ms — nothing ever waits for the finished tree. Every run prints its own timeline to the
console, and `keyloom.config.slowRequestMs = 400` slows the backend on purpose so the order is
visible.

Running at `maxDepth: 4`; `maxDepth: 1` is the degrade-safe fallback and a one-line change — see
`docs/DESIGN.md` §13. Not yet built: SVG edges and hold-to-reveal (#7).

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

`Re-rooted — spine promoted, no request` or `Re-rooted — window extended` is what you should see
after every commit, and it is the load-bearing one. The subtree under a node was generated from
the prompt `buffer + path(node)`, and after committing that node the buffer *is* that prompt, bit
for bit — so the tokens the model already produced past the committed phrase are still exactly
valid and get promoted rather than refetched, and the off-row phrases already paid for are
adopted by the columns that shift left into their place. `window extended` is the normal case at
four columns: the promoted tail refills the columns it reaches and the rest of the grid asks for
more tokens, which is one warm request rather than a regenerated tree. A commit that reports
`Cold` instead means the prompt prefix was perturbed — that one is worth investigating.

`window.keyloom.graph` in devtools dumps the current snapshot — every slot, its status, its
hotkey and the exact text it would commit.

## Tuning fork placement

Where the graph branches is decided by named values in `src/config.ts`, and they are the knobs
worth touching:

| Knob | What it does |
| --- | --- |
| `forkTop1Probability` | Branch where the taken token fell below this probability |
| `forkMetric` | `top1` or `entropy`; entropy is the better instrument once tuning seriously |
| `minPhraseWords` / `maxPhraseWords` | Floor and ceiling on node length, in words |
| `minAlternativeProbability` | How probable a runner-up must be to earn a hotkey |
| `maxSiblings` | Alternatives offered per hop — the upper and lower rows |
| `maxDepth` | Grid columns, so also the most hops one keypress can commit; `1` is the degrade-safe configuration |

`minPhraseWords` exists because of a measurement, not a preference: `llama-3.2-1b` is diffuse —
only 2 of 16 positions in a sample continuation were above p=0.6 — so the threshold alone fires
almost everywhere and every node came out one word long. `CLAUDE.md` has the numbers. Re-measure
before tuning, and before sizing the model up (#8).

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
  config.ts                    backend, decoding params and fork thresholds — the only place
                               any of them live
  prediction/
    PredictionSource.ts        the only module that knows HTTP or LM Studio exists
    types.ts                   tokens, alternatives, typed errors
  buffer/
    BufferStore.ts             the text, and the one ordered stack that undoes it
    diff.ts                    what the user did to the text, worked out from the text
    types.ts                   edits, action kinds, the text surface a store drives
  graph/
    forks.ts                   streamed tokens → one readable phrase + its branch point
    GraphStore.ts              which node is in which slot, what a hotkey may commit, and
                               the cache an undo restores a graph from
    ExpansionScheduler.ts      the serial request queue, its ordering and cancellation
    keymap.ts                  slot ↔ event.code, and the rule that a key means a place
    types.ts                   slots, node status, continuations, hops
  input/
    InputRouter.ts             keydown → intent. event.code only, always preventDefault
  ui/
    BufferView.ts              textarea + mirror layer that renders ghost text at the caret,
                               and reports what the user did to the text
    GraphView.ts               CSS Grid of fixed slots, right of the buffer
    StatusBar.ts               latency readout and error surface
  main.ts                      wiring, and nothing else
```

Two files to read before editing them:

- `PredictionSource.ts` — the endpoint and the message role are both non-obvious, and getting
  either wrong fails silently rather than loudly.
- `forks.ts` — the shape of the whole graph comes out of it, and the reasons a cut is or isn't
  allowed somewhere are not guessable from the code alone.
