# KeyLoom — Design Decisions

Companion to `CLAUDE.md`. That file states *what the rules are*; this one records *why*, and
what was rejected. Decisions are ordered as they were resolved, because most of them
constrain the ones below.

Settled 2026-07-31. Marked ⚠️ where a decision was taken against the recommendation — not to
re-litigate, but so the accepted cost is visible if symptoms show up later.

---

## Motivation

Autocomplete is passive and linear: it interrupts to offer one low-context guess, so
evaluating it costs more flow than it saves. For writers — especially non-native speakers —
the friction is specifically in *phrasing*, not spelling.

KeyLoom inverts the relationship. The model proposes a spatial field of phrasings; the user
navigates it by touch. The model never inserts text on its own — every character is the
result of a deliberate keypress. Speed comes from each keypress being worth several words,
not from surrendering control.

---

## 1. Integration surface — standalone app

**Decided:** a self-contained app the user types *into*, not a system-wide input layer.

The starting worry was macOS code-signing eating the timeline. It doesn't apply: an unsigned
bundle runs fine on the machine that built it, and certificates only matter for distribution
to *other* Macs.

The real trap was elsewhere. Apps that tap *global* keyboard events need Accessibility (TCC)
permission, and unsigned builds get re-prompted on every rebuild — that genuinely would have
cost days. A standalone app with its own window never taps global events; it reads key events
in its own focused window. No TCC, no entitlements, no certificates.

**Rejected:** system-wide IME/overlay — IMEs can't easily draw arbitrary overlays, reading the
host app's buffer is unreliable per-app, and modifier-held interception fights the host's own
bindings. Revisit only after the interaction model is proven.

## 2. Stack — Vite + TypeScript in Chrome

**Decided:** plain Vite + TS, run chromeless:

```bash
open -na "Google Chrome" --args --app=http://localhost:5173
```

Electron was the intuition, and it does solve keybinding — but it solves it with Chromium's
DOM events, which a browser tab already gives you. Electron's `globalShortcut` is the
*system-wide* API and only fires on press with no hold/release semantics, so it's strictly
worse here than ordinary `keydown`/`keyup`. That makes packaging separable from the
interaction model, so it's deferred: wrapping this in Electron later is roughly an hour and
requires no rewrite.

The one thing a browser costs is reserved shortcuts — `⌘W`/`⌘T`/`⌘number` can't be
intercepted. Choosing `⌥` as the graph modifier makes that moot, since `⌥` and `⌃` are fully
preventable.

**Rejected:** Tauri (Rust toolchain on a deadline, plus a WebKit rather than Chromium
webview); native Swift (best latency, but hand-rolling graph rendering is the biggest time
sink available).

## 3. Node granularity — adaptive chunk to the next fork

**Decided:** a node holds as many tokens as the model was confident about, cut where it
becomes uncertain.

"Project high-probability continuations" hides an ambiguity. Single model tokens are subword
fragments — a node reading `bec` can't be evaluated at a glance, which defeats a
high-visibility overlay. But fixed word-sized chunks fork on word boundaries whether or not a
choice exists there, burning a hop on words the model was 99% sure about.

Adaptive chunking puts forks exactly where a phrasing decision genuinely exists. Start at
"top-1 probability < 0.6"; prefer entropy over the top-k when tuning properly, since entropy
separates "two real options" from "one option and a long tail".

**Rejected:** single tokens (unreadable); fixed chunks (forks in meaningless places); whole
clauses (a hop committing 8 words undermines deterministic control, and latency is worst).

The free per-position `top_logprobs` tree is still kept — as the *skeleton*, never as visible
labels.

**Refinement, measured while implementing (issue #2).** The threshold on its own does not
produce phrases with this model. Over a 16-token continuation, `llama-3.2-1b` put only 2 of 16
positions above p=0.6; most sat between 0.11 and 0.36. A 0.6 cut therefore fires almost
everywhere and every node came out one word long — formally "cut at uncertainty", practically
useless.

Resolved with a **word floor** (`minPhraseWords`, currently 3) rather than a lower threshold. A
lower threshold would move the branch point to wherever the number happens to bite and would
need re-tuning per model; a floor leaves the branch at the first genuine decision and stops
binding by itself once a model is sharp enough. Cuts still land on uncertainty — confident
positions inside the floor are skipped rather than cut at — so the mechanism is unchanged; only
its minimum is. Node length is now bounded on both sides, for the same reason at each end:
glanceability.

This is the first concrete evidence for the §5 note that `1b` was a latency choice, not a
quality one. Sizing up is issue #8, and the floor should be re-measured, not assumed, when it
happens.

## 4. Backend — LM Studio, behind an adapter

**Decided:** LM Studio, with all HTTP confined to a single `PredictionSource` module.

LM Studio was preferred for stability. Worth being precise about what that means: LM Studio
*bundles* llama.cpp and MLX as its engines, so this isn't a different inference engine from
llama.cpp — it's a managed wrapper around the same one. The stability is in packaging, model
management, and updates, which is real value on a short timeline.

Since LM Studio, Ollama, and `llama-server` all speak OpenAI-shaped APIs, keeping the adapter
boundary narrow makes this reversible: a backend swap is a base-URL change. Worth preserving,
because the logprobs surface turned out to be the fragile part (§6).

**Rejected:** raw `llama-server` (more control over cache/slot flags, but hand-managed
binaries); MLX (fastest, and raw logits would allow true KV-sharing tree search — the
theoretical ideal, but a Python env and real scope-creep risk); in-browser WebGPU (no server
at all, but slowest, huge cold load, and you end up debugging GPU instead of UX).

## 5. Model type — base model, not instruct

**Decided:** a **base** GGUF (`mradermacher/Llama-3.2-1B-GGUF`, Q8_0).

Three reasons, in increasing order of how easy they are to overlook:

1. Instruct models are trained to *respond*, not continue. Verified — see §6.
2. Chat-tuned probability distributions are RLHF-skewed. Fork placement is driven entirely by
   those probabilities, so a miscalibrated model puts forks in the wrong places. This is the
   reason that matters most and shows up least obviously.
3. A raw buffer as prompt means each hop is a pure prefix extension, maximizing KV cache
   reuse. Chat templates wrap the text in role markers, perturbing the prefix.

`1b` is a latency choice, not a quality one. Quality is unevaluated; sizing to a 3B base model
is the first lever if predictions are weak.

## 6. The logprobs contract — assistant prefill ⚠️ *(discovered, not chosen)*

The decisions above imply raw-prompt completions with logprobs. Verification showed LM Studio
does not offer that combination:

| Endpoint | Raw prompt? | logprobs |
| --- | --- | --- |
| `/v1/completions` | yes | **`null`** |
| `/api/v0/completions` | yes | **`null`** |
| `/v1/chat/completions` | templated | **works** |

Logprobs exist only on the templated endpoint — and templating a base model made it start a
new sentence instead of continuing. The two requirements appeared mutually exclusive.

**Resolution:** LM Studio leaves a trailing `assistant` turn open, so an assistant-role
message functions as a raw prefill. Same buffer, three framings:

| Framing | Output |
| --- | --- |
| `role: "assistant"` | `" for 2 hours due to a technical issue."` ✅ |
| `role: "user"` | `" The flight was cancelled.\nI am a human"` ❌ |
| system-steer + user | `"1,000 miles from the airport\nHuman:"` ❌ |

Assistant prefill gives raw-completion behaviour *and* per-token top-k, over plain HTTP with
no GUI config and no SDK. Confirmed working under streaming, and prefix caching holds through
it.

This is the most fragile assumption in the project — it depends on LM Studio's template
handling. Re-verify after any LM Studio upgrade. `/v1/completions` returns `logprobs: null`
silently rather than erroring, so a regression here will look like bad predictions, not like a
failure.

## 7. Typing vs the graph — filter now, refresh behind

**Decided:** a typed character immediately prefix-filters the live tree; surviving branches
stay on screen and stay pressable with no round-trip. A debounced regeneration runs in
parallel and swaps in when it lands.

The spec said typing "dismisses non-matching branches" *and* "updates the LLM context" —
two different mechanisms. Read as invalidate-and-regenerate, the graph blinks empty on every
keystroke and is only ever visible when you pause, which is exactly the passive autocomplete
this project rejects. Read as filtering, it's free latency hiding: type `d` and the `delayed`
branch survives instantly because it still prefix-matches.

Filtering also turns typing into a way to *steer* the graph rather than merely bypass it,
which fits the instrument framing better than either mechanism alone.

Requires tracking a consumed-prefix offset per node.

**Rejected:** invalidate-and-regenerate (simplest, but empty graph while typing); filter-only
until dead (fewest requests, but narrows to one stale branch offering nothing new).

## 8. Traversal — whole-tree addressing ⚠️ *against recommendation*

**Decided:** every visible node across all depths gets its own hotkey; one press commits the
entire path to it.

Recommended instead was frontier-only with repeated presses descending (4 keys, positionally
stable, muscle memory fires blind). Whole-tree addressing was chosen for maximum text per
keypress and fuller use of the spatial layout.

**Accepted costs:**

- Requires a full tree, always — mitigated by progressive expansion (§9).
- The user must *read* before pressing, unlike blind frontier rolling. This is the real cost.
  It's also what makes §9 viable, since reading time is latency cover.
- Key meaning would churn with content — repaired by positional slot assignment (§10). This
  mitigation is load-bearing; without it the choice doesn't work.

*Symptom to watch:* if you find yourself reading the graph on every hop rather than reaching
by feel, frontier-only is the fallback, and §10's positional slots make the switch cheap.

An incidental clarification: hold-detection isn't needed to make chords work. `⌥H` arrives as
one `keydown` with `altKey: true`. What *holding* buys is progressive disclosure — labels fade
in while the modifier is down. "Hold" is a rendering concern, not input routing.

## 9. Tree budget — progressive expansion

**Decided:** paint the spine immediately, then stream expansions in priority order,
activating each hotkey the moment its node becomes a readable phrase.

Forced by two measurements. LM Studio **serializes** requests — 1/77 ms, 3/153 ms, 6/336 ms,
10/467 ms, so ~47 ms per queued request and fanning out buys nothing. A fully expanded 3×3
tree is ~12 requests ≈ 560 ms, too slow to feel like an instrument. But warm TTFT is **13 ms**,
so *first paint* is nearly free.

Two properties make this work:

- Every request returns top-k at every position, so one spine request yields fork candidates
  along the entire greedy path for free. Requests are spent only on turning candidate tokens
  into readable phrases.
- Whole-tree addressing requires 300–500 ms of reading anyway (§8). The tree completes under
  the cover of the user's attention.

```
t=13ms   spine paints; fork candidates known from logprobs
t=60ms   fork 1 expanded → ⌥h LIVE
t=110ms  fork 2 expanded → ⌥n LIVE
t=155ms  fork 3 expanded → ⌥y LIVE
t=200ms  children of fork 1 → ⌥j, ⌥u, ⌥m LIVE
```

Never blocks; degrades gracefully under load. The invariant that makes it safe: **a hotkey
binds only once its node is a real phrase.**

**Rejected:** wait-for-complete-tree (~200 ms blank on every hop); narrowing to 2 branches to
buy depth (only two phrasings on offer undercuts the whole motivation); token-only deep tree
(one request, but unreadable labels — contradicts §3).

**Refinement, measured while implementing (issue #6).** "In priority order" turns out to name
two orderings, and only one of them is this one. The obvious reading — finish the spine, then
expand the branches shallowest-first — spends its first requests extending the window into
columns 3 and 4, which are the last two columns the user reads and the ones a commit at
column 1 throws away. So window extensions and branch expansions are ranked *against each
other*, by the column each one serves: shallowest first, the window before the alternatives
inside a column (a column still growing has no readable phrase at all, so it owns the home-row
key), then the most probable alternative. The queue is re-derived after every request, because
extending the window plants columns whose branches did not exist a request ago.

Measured cold on `"The flight was delayed "`: 8 serialized requests, 1169 ms to 11 of the 12
slots — but 4 slots pressable at 244 ms off the first request, and column 1's two alternatives
live by 511 ms, inside the reading window §8 asks for. A commit at column 3 then re-rooted in
326 ms and 2 requests. The full tree is therefore *slower* than the 560 ms sketched above and
the instrument is not, which is the distinction progressive expansion exists to draw — so the
timeline is now instrumented per run rather than argued for, and `config.slowRequestMs` slows
the backend on purpose, since an ordering is invisible when every request lands in 47 ms.

## 10. Keymap — positional grid, right hand

**Decided:** keyboard column = graph depth, keyboard row = vertical position. The graph
renders right of the buffer, so the grid is the right hand.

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

Content-based labels would churn on every regeneration and muscle memory would never form —
the main objection to §8. Positional assignment fixes a key's meaning to a *spatial location*,
so it survives arbitrary content change. Rolling fingers rightward traces a path deeper into
the graph, which is the isomorphism the project is named for.

15 slots available; prune to ~3×4 in practice.

**Consequence — the greedy spine occupies the home row.** The model's most likely continuation
sits permanently under resting fingers, and diverging from the default is a physical reach up
or down. `h→j→k→l` accepts the default path progressively. This is the detail that earns the
"instrument" framing, and it's worth protecting in any future keymap change.

**Consequence — a column is a hop, and a row is a phrasing of it.** *(Settled while building
the multi-depth grid; the sketch above is looser than the grid can be.)* Three rows is three
nodes per column, so a column holds one greedy node and at most two alternatives **to that
same node** — the three ways this one hop could go. Depth is therefore *sequence*: column 2
holds the continuations of column 1's home-row node, column 3 of column 2's, and pressing a
key commits every home-row node to its left and then its own. This is what the §9 timeline
already says — "children of fork 1 → `⌥j`, `⌥u`, `⌥m`", one node's children filling the whole
next column — and it is the only projection that keeps the home row greedy all the way right,
since a column fed by three different parents has no single greedy child to put under the
resting finger.

It also makes pruning positional rather than arbitrary: the tree generated is exactly the tree
the grid can address. Width prunes to the two most probable alternatives at a hop, depth to the
columns that have keys, and the sub-branches of an off-row node are never generated at all,
because no key could ever reach one.

The cost is that a row's cells can belong to different paths — `⌥n` and `⌥j` may read the same
because one is an alternative *first* hop and the other the second hop of the default. Reading
before pressing is already the accepted cost of §8; the SVG edges are what make it unambiguous,
which is why they are not decoration.

**Consequence — no layout algorithm is needed.** Because nodes are addressed by fixed grid
slot, placement is a CSS Grid with an SVG edge overlay. No force-directed layout, no tree
layout pass.

**Consequence — the home row is nearly free.** The columns are cut out of one continuous token
run: the first phrase is column 1, the next phrase out of what is left is column 2, and so on.
So a four-column home row costs the tokens of one window rather than four requests, and only
the off-row alternatives are paid for individually. This is the §12 observation spent ahead of
the commit instead of after it.

Empty slots stay empty; never renumber to fill gaps, or key meaning shifts and §8's mitigation
is lost.

**Rejected:** flat reading-order `a s d f g h j k l` (trivial, best finger positions, but
inserting one branch shifts every later key); two-key path chords (general and stable, but two
keystrokes per commit breaks the single-motion feel).

## 11. Undo — hop-granular

**Decided:** each commit records exactly which characters it inserted. `⌥⌫` pops one whole hop
and restores the graph that accompanied it from cache. Plain `⌫` still deletes one character.
Typed characters and hops share one ordered stack.

A hop is one decision that inserted many characters, so character-level undo is the wrong
granularity for reversing it. Restoring from cache also avoids a regeneration round-trip.

**Rejected:** overloading plain `⌫` (no new key to learn, but the same key sometimes removing
one character and sometimes six words makes backspace untrustworthy, and you lose the ability
to trim an accepted phrase by hand); native browser undo (zero code, but it groups by its own
heuristics and can't restore graph state — incompatible with "total deterministic control").

## 12. Re-rooting on commit

**Decided:** committing a hop promotes the committed node's existing subtree to the new root
level and expands only the newly-exposed frontier. It does not regenerate.

Not a trade-off — a correctness observation. The subtree under `X` was generated from the
prompt `buffer + path(X)`. After committing `X`, the buffer *is* `buffer + path(X)`,
bit-identical. The subtree is therefore still exactly valid. Regenerating would discard most
of the request budget for no gain.

Combined with 13 ms warm TTFT (§9), hops cost near zero and the graph essentially never
stalls.

## 13. First milestone — full tree ⚠️ *against recommendation*

**Decided:** build the whole thing — 3×4 addressable grid, progressive expansion scheduler,
request cancellation, SVG edges.

Recommended instead was a depth-1 vertical slice to prove the feel before building the
scheduler, since the scheduler is the most intricate piece and debugging concurrency before
knowing the UX is good is the classic way to lose a deadline.

Chosen anyway, to deliver the actual vision rather than a reduced one.

**Mitigation:** a `maxDepth` config knob. `maxDepth: 1` degrades to exactly the recommended
vertical slice — full loop, no scheduler concurrency — as a one-line change rather than a
teardown. Build the scheduler behind that knob so the fallback stays available.
