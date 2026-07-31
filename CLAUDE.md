# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project status

Milestones 1–3 are in (issues #1, #2, #3). The buffer streams a live continuation as inline
ghost text; forks are cut out of the logprob stream into readable phrase nodes; three
candidates render in the home-row column with live hotkeys; `⌥h`/`⌥y`/`⌥n` commit a whole
phrase, and committing re-roots the tree rather than regenerating it. Typing steers the graph
instead of destroying it: a typed character prefix-filters the live tree with no request, and
the surviving branches stay pressable and commit only what has not been typed yet. Every
module named under "Architecture" now exists.

It runs at **`maxDepth: 1`** — the degrade-safe configuration (see "Known risks"). Still to
build: hop-granular undo (#4), depth beyond the first column (#5), priority scheduling across
depths (#6), SVG edges and modifier-hold disclosure (#7).

```bash
npm run dev        # Vite on :5173
npm run app        # opens it chromeless in Chrome
npm run typecheck  # tsc --noEmit
npm run build      # typecheck + bundle
```

No test runner yet. `README.md` covers running it end to end.

## What KeyLoom is

A spatial predictive-input instrument. The user types into a buffer; a local LLM projects
candidate continuations to the right of the buffer as a graph of phrase nodes; each visible
node has a fixed hotkey, and pressing `⌥`+hotkey commits that node's entire path into the
buffer. The user keeps deterministic control — the model never writes anything the user did
not press a key for.

Stack: Vite + TypeScript, no framework required. Runs in Chrome. Inference is LM Studio on
`localhost:1234`. There is no backend of our own.

## Verified environment facts

These were established empirically on this machine (Apple M4 Pro, 24 GB). They are not
assumptions — but re-verify after an LM Studio upgrade, since the logprobs surface is the
fragile part.

`lms` is installed but **not on `PATH`**:

```bash
export PATH="$HOME/.lmstudio/bin:$PATH"
```

Model in use: `llama-3.2-1b` — a **base** (non-instruct) Q8_0 GGUF from
`mradermacher/Llama-3.2-1B-GGUF`. Base is deliberate: instruct models answer text instead of
continuing it, and their probability distributions are RLHF-skewed, which corrupts fork
placement (see "Fork detection" below).

```bash
lms server start                       # serves :1234
lms load llama-3.2-1b --gpu max -y     # ~19s cold load
lms ps                                 # what's resident
lms server stop
```

## The API contract (read before touching the inference client)

LM Studio exposes per-token logprobs on **only one endpoint**, and it is not the obvious one.
Getting this wrong costs hours, so it is recorded here explicitly.

| Endpoint | Raw prompt? | logprobs |
| --- | --- | --- |
| `/v1/completions` | yes | **`null` — unsupported** |
| `/api/v0/completions` | yes | **`null` — unsupported** |
| `/v1/chat/completions` | templated | **works** |

Logprobs are only available on the chat endpoint, but the chat endpoint applies a chat
template — and wrapping a base model in a chat template makes it start a *new* sentence
instead of continuing ours.

**The resolution: assistant-role prefill.** LM Studio leaves a trailing `assistant` turn
open, so an assistant message acts as a raw prefill. This yields clean continuation *and*
logprobs:

```jsonc
POST http://localhost:1234/v1/chat/completions
{
  "model": "llama-3.2-1b",
  "messages": [{ "role": "assistant", "content": "<the entire buffer>" }],
  "logprobs": true,
  "top_logprobs": 5,
  "max_tokens": 16,
  "temperature": 0,
  "stream": true
}
```

Measured behaviour of the three framings, same buffer `"The flight was delayed"`:

- `role: "assistant"` → `" for 2 hours due to a technical issue."` ✅ continues
- `role: "user"` → `" The flight was cancelled.\nI am a human"` ❌ goes meta
- system-steer + user → `"1,000 miles from the airport\nHuman:"` ❌ worse

Never send `role: "user"`, and never use `/v1/completions` — it silently returns
`logprobs: null` rather than erroring, so the failure is easy to miss.

**LM Studio serves no CORS headers**, and answers the preflight with a 400. So the request
above works from `curl` and from Node but is blocked from the browser — a failure that looks
like a dead server while LM Studio's own UI reports everything healthy. The app therefore calls
`/api/model/v1` and `vite.config.ts` proxies it, keeping the request same-origin. Don't "fix"
`config.baseUrl` back to an absolute `http://localhost:1234` URL; that reintroduces the block.

**LM Studio also substitutes the loaded model** when the requested id doesn't resolve, and
answers `200` with no warning. Since serving an instruct model in place of a base one corrupts
fork placement without erroring anywhere, the served model is read back off the stream and a
mismatch is surfaced in the UI.

## Measured latency baselines

Streaming, `max_tokens: 16`, `temperature: 0`. Reproduce with a script under
`scratch/`-style throwaway files, not committed.

| Scenario | TTFT | Throughput |
| --- | --- | --- |
| Cold, short buffer | 107 ms | 74 tok/s |
| Warm (prefix cache hit) | 16 ms | 133 tok/s |
| Cold, ~150-token buffer | 56 ms | 102 tok/s |
| Warm, long buffer | 11 ms | 143 tok/s |
| **Warm + appended hop** (hot path) | **13 ms** | 142 tok/s |

Two things follow, and the whole design leans on them:

**Prefix caching works through assistant prefill.** Committing a hop appends to the buffer,
which extends the prompt prefix, so the KV cache stays valid. A hop costs ~13 ms of model
latency, not a full round trip. Anything that perturbs the prompt prefix (adding a system
message, reformatting, trimming from the front) destroys this and makes every hop ~10×
slower. Treat prefix stability as a performance invariant.

**LM Studio serializes requests — there is no continuous batching.** Wall time scales
linearly with concurrency: 1 req 77 ms, 3 req 153 ms, 6 req 336 ms, 10 req 467 ms.
Budget ~47 ms per queued request. Firing more requests in parallel buys nothing; the
expansion scheduler must treat request slots as a scarce serial resource and prioritize,
not fan out.

## Architecture

Unidirectional: input events mutate a single store, the store drives generation, generation
results mutate the store, the store renders. No component talks to the model directly.

```
keydown ──▶ InputRouter ──▶ BufferStore ──┬──▶ GraphStore ──▶ Renderer
                                          │         ▲
                                          └──▶ ExpansionScheduler
                                                    │
                                              PredictionSource
                                                    │
                                          LM Studio :1234
```

- **InputRouter** — classifies each keydown into: plain character, `⌥`+grid-key (commit),
  `⌥⌫` (undo hop), or modifier-only (reveal labels). Dispatches; owns no state. Only the
  commit chord is bound so far; undo is #4 and label disclosure is #7.
- **BufferStore** — the text, plus the hop/edit undo stack. Single source of truth for what
  the user has actually committed. Not split out yet: `BufferView` holds the text, and the undo
  stack arrives with #4.
- **GraphStore** — the current tree: nodes, their grid slots, their hotkeys, and per-node
  status (`candidate` → `expanding` → `ready`). A tree is stored against the exact buffer prefix
  it continues, plus the characters typed into it since — so a tree's prefix and its
  consumed-prefix offset together say which buffer it is valid for, and "never bind a hotkey to
  a stale node" stays one comparison rather than a discipline.
- **ExpansionScheduler** — the hard part. Owns the serial request queue, priority ordering,
  and cancellation. Currently the depth-1 shape: spine, then window extension, then runners-up
  in rank order. Priority across depths is #6.
- **PredictionSource** — the only module that knows HTTP or LM Studio exists. Keep this
  boundary narrow: LM Studio, Ollama, and `llama-server` all speak OpenAI-shaped APIs, so
  swapping backends should be a base-URL change, not a refactor.
- **Renderer** — CSS Grid for node placement, SVG overlay for edges. `GraphView` builds its
  cells once and only swaps their contents, so a slot is a fixed place in the DOM and not
  something a render pass could reorder. Edges are #7.

### Fork detection

A node accumulates streamed tokens and is cut where the model becomes genuinely uncertain —
that is where a phrasing choice actually exists. Lives in `src/graph/forks.ts`; every threshold
it reads is a named value in `config.ts`.

The alternatives at a cut point come free from `top_logprobs` — a single request yields the
greedy spine *and* the fork candidates at every position along it. Requests are only spent
turning a candidate *token* into a readable *phrase*.

Node labels must be human-readable phrases. Raw model tokens are subword fragments (`bec`,
`ause`) and are never shown as labels — though they are perfectly good as the tree skeleton.
Two rules keep fragments off the screen: a cut may only land on a word boundary, and an
unexpanded candidate renders as `…` rather than as its opening token. The cost of the first is
that a genuinely mid-word fork (`delayed` vs `delaying`) is skipped rather than offered — a
missed branch is invisible, a fragment label is a broken instrument.

**Measured: `llama-3.2-1b` is diffuse, and a probability threshold alone is not enough.** Over
a 16-token continuation of `"The flight was delayed"`, only 2 of 16 positions had a top-1
probability above 0.6 — most sat between 0.11 and 0.36. At the recommended 0.6 threshold that
means a fork at nearly every position, and every node came out **one word long**, discarding
the premise that a keypress is worth several words.

The fix is `minPhraseWords` (currently 3) — a floor on how early a cut may land — rather than a
lower threshold. The floor keeps the branch point at the first genuine decision instead of
sliding it to wherever a tuned threshold happens to bite, and it stops binding by itself on a
sharper model. Cuts still land on uncertainty: confident positions inside the floor are skipped,
not cut at, so this is not a fixed chunk size. Re-measure the distribution before tuning any of
this, and before sizing the model up (#8).

`config.forkMetric` switches to entropy, which is the better instrument once tuning seriously:
entropy distinguishes "two good options" from "one good option and a long tail" and top-1 alone
cannot. It is estimated over the returned top-k only, so it reads low — which is the right
direction to be wrong in, since it under-reports uncertainty rather than branching on noise.

### The hotkey grid

Keyboard geometry mirrors graph geometry: keyboard column = graph depth, keyboard row =
vertical position. The graph renders to the right of the buffer, so it's the right hand.

```
GRAPH (right of buffer)          KEYBOARD (hold left ⌥)
depth →  1     2     3     4     ┌───┬───┬───┬───┐
                                 │ Y │ U │ I │ O │   ▲ upper siblings
  ┌── because of ─┬─ a ─── tech  ├───┼───┼───┼───┤
  │               └─ the ─ crew  │ H │ J │ K │ L │   ◀ SPINE (home row)
──┼── due to ────── severe       ├───┼───┼───┼───┤
  └── and the ───── crew         │ N │ M │ , │ . │   ▼ lower siblings
                                 └───┴───┴───┴───┘
```

Two rules that carry the whole interaction:

1. **A key's meaning is its slot, never its content.** Slots are assigned by position, so a
   key means the same spatial location no matter how the text churns. This is what makes
   muscle memory possible under whole-tree addressing. Never renumber slots to "fill gaps" —
   an empty slot must stay empty.
2. **The greedy spine occupies the home row.** The model's most likely continuation sits
   under resting fingers; diverging from it is a physical reach up or down. Rolling
   `h→j→k→l` accepts the default path progressively.

Bind on `event.code` (`KeyH`, `Comma`, `Period`, `Slash`) and always `preventDefault()`.
Never bind `event.key`: on macOS `⌥`+letter emits dead keys and special characters (`⌥n` is a
combining tilde, `⌥,` is `≤`), so `event.key` is unusable for this.

Avoid `⌘` combinations entirely — `⌘W`/`⌘T`/`⌘number` cannot be intercepted in a browser tab.
`⌥` and `⌃` are fully preventable.

## Invariants

Violating any of these produces a subtly broken instrument rather than an obvious bug, so
they're worth stating.

- **A hotkey binds only to a `ready` node.** Never to a `candidate` (unexpanded) node, and
  never to a stale node from a superseded tree. A keypress must always commit exactly the
  text the user could read in that slot.
- **Typing filters the live tree before any request is made.** A typed character
  prefix-filters existing branches; surviving branches stay on screen and stay pressable with
  zero round-trip, committing only the part not yet typed. Regeneration happens in the
  background and swaps in when it lands. The graph should never blink empty while the user
  types — that reduces the instrument to the passive autocomplete the project exists to
  replace. A branch that stops matching leaves its slot *empty*; it is never back-filled.
- **A node renders only what it would still insert.** The consumed prefix is already at the
  caret in real text, so a slot repeating it would read as a promise to type it twice. The one
  exception is display-only: a consumed prefix that lands mid-word is shown dimmed alongside
  the remainder, so the label stays a whole word rather than the fragment the model produced.
- **Committing a hop re-roots the tree; it does not regenerate it.** The subtree under node
  `X` was generated from the prompt `buffer + path(X)`, and after committing `X` the buffer
  *is* `buffer + path(X)` — bit-identical. So the subtree is still exactly valid: promote it
  and expand only the newly-exposed frontier. Discarding it wastes the majority of your
  request budget.
- **Undo is hop-granular.** One `⌥⌫` removes one whole commit and restores the graph that
  accompanied it from cache. Plain `⌫` still deletes one character. Typed characters and hops
  share one ordered undo stack.
- **The prompt prefix is append-only during a composition.** See the caching note above.
- **In-flight requests are cancelled on buffer change.** Use `AbortController`. Because
  requests are serialized, an un-cancelled stale request delays every live one behind it.

## Known risks

- **The expansion scheduler is the highest-risk component** and was deliberately scoped into
  the first milestone rather than deferred. The `maxDepth` knob is in `config.ts` and the app
  currently ships at `maxDepth: 1` — the single-depth vertical slice, which exercises the whole
  loop (fork detection, spatial layout, hotkey commit, re-rooting) without the scheduler's
  concurrency logic. Build the deeper scheduler behind that knob so falling back stays a
  one-line change rather than a teardown.
- **Whole-tree addressing requires reading before pressing.** This is the accepted cost of
  committing multi-word paths in one keypress; progressive expansion is what makes it viable,
  by spending the user's ~300–500 ms of reading time on generation. If the tree ever finishes
  materially later than that, the design premise weakens — measure it.
- **`llama-3.2-1b` was chosen for latency, not quality.** Prediction quality has not been
  evaluated. Sizing up to a 3B base model is the first lever if suggestions are weak; the
  latency table above has headroom for it.
