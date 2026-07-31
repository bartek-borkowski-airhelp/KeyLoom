/**
 * Wiring, and nothing else.
 *
 * The dataflow is unidirectional and every arrow in it is here:
 *
 *   keydown ─▶ InputRouter ─▶ BufferStore ─┬─▶ GraphStore ─▶ GraphView
 *                                          └─▶ ExpansionScheduler ─▶ PredictionSource
 *
 * Input mutates the buffer, the buffer drives generation, generation results mutate the
 * store, and the store renders. No component talks to the model directly and nothing
 * renders from anywhere but a store snapshot.
 *
 * `BufferView` sits under `BufferStore` as its text surface: it reports what the user did
 * to the text and renders the ghost, and the store keeps the ordered history of it.
 *
 * The grid runs to `config.maxDepth` columns, so a keypress commits a whole path — see
 * `GraphStore` for what a column means. `maxDepth: 1` remains the degrade-safe
 * configuration and a one-line change back (DESIGN.md §13). Still to come: SVG edges with
 * modifier-hold disclosure (#7).
 */
import './style.css';
import { BufferStore } from './buffer/BufferStore.ts';
import { config } from './config.ts';
import {
  ExpansionScheduler,
  type SpineReport,
  type TreeReport,
} from './graph/ExpansionScheduler.ts';
import { GraphStore } from './graph/GraphStore.ts';
import { clampDepth, glyphForCode } from './graph/keymap.ts';
import type { GraphSnapshot } from './graph/types.ts';
import { InputRouter } from './input/InputRouter.ts';
import { healPrompt } from './prediction/healing.ts';
import { PredictionSource } from './prediction/PredictionSource.ts';
import { PredictionError } from './prediction/types.ts';
import { BufferView } from './ui/BufferView.ts';
import { GraphView } from './ui/GraphView.ts';
import { StatusBar } from './ui/StatusBar.ts';

const root = document.querySelector<HTMLDivElement>('#app');
if (!root) throw new Error('#app not found');

root.innerHTML = `
  <header class="masthead">
    <h1>KeyLoom</h1>
    <p>
      Type. Candidate phrasings appear to the right — hold <kbd>⌥</kbd> and press the key
      in a slot to commit everything on the path to it. The home row is the model's most
      likely continuation, so <kbd>⌥H</kbd> takes the next phrase and <kbd>⌥J</kbd> takes
      that one and the one after it; reach up or down for a different phrasing of the same
      hop. <kbd>⌥⌫</kbd> takes back your last action — a whole commit, or a character.
    </p>
  </header>
  <div class="workbench"></div>
`;

const workbench = root.querySelector<HTMLDivElement>('.workbench');
if (!workbench) throw new Error('.workbench not found');

const status = new StatusBar(root);
const graph = new GraphStore();
const source = new PredictionSource();

let debounceTimer: number | undefined;
/**
 * The prefix of the last request that actually reached the model — used to tell a warm
 * hop from a cold one. Only a completed request prefills the KV cache, so this is
 * written on success, never at dispatch.
 */
let lastPrompt = '';
/**
 * What set the current run going, and what first paint cost it.
 *
 * Both are for the tree report, which lands after the run is over and would otherwise have
 * nothing to say about how it started. Which is the interesting part: "a commit took 280 ms
 * to fill the grid" is the §9 claim being tested, and "a keystroke did" is not the same
 * measurement at all.
 */
let origin = 'typing';
let firstPaint = '';

// The view is the store's text surface: it reports what the user did, the store keeps the
// ordered history of it. Both callbacks fire on user events, so neither runs before the
// store below exists.
const view = new BufferView(workbench, {
  onPrefixChange: (prefix) => schedule(prefix),
  onEdit: (edit) => buffer.record(edit),
});
const buffer = new BufferStore(view);
const graphView = new GraphView(workbench, clampDepth(config.maxDepth));

const scheduler = new ExpansionScheduler(source, graph, {
  onSpine: (report) => reportSpine(report),
  onSettled: (report) => reportTree(report),
  onError: (error) => reportError(error),
});

/**
 * Render the graph.
 *
 * Staleness is derived rather than stored: a tree belongs to one exact buffer prefix,
 * so a snapshot whose prefix isn't the buffer's is a superseded tree. It has to be
 * repainted when the *buffer* moves as well as when the store does — the nodes stay on
 * screen, and if they weren't re-marked they would go on reading as pressable while
 * the store was already refusing them.
 */
function paint(snapshot: GraphSnapshot = graph.snapshot()): void {
  const stale = snapshot.prefix !== buffer.prefix;
  graphView.render(snapshot, stale);
  // A ghost belongs at the caret it was generated for. A stale snapshot describes a
  // prefix the buffer no longer has, so splicing its spine in would put words in the
  // middle of a sentence the user is still typing.
  if (!stale) view.setGhost(snapshot.ghost);
}

graph.subscribe(paint);

new InputRouter(document, {
  onCommit: (code) => commit(code),
  onUndo: () => undo(),
});
view.focus();

/**
 * Commit the node bound to `code` — the whole path to it, in one action.
 *
 * The store returns null for an empty slot, for a branch that is not yet a readable
 * phrase, and for any node belonging to a superseded tree — so this can only ever
 * insert text the user could read in that slot.
 */
function commit(code: string): void {
  const hop = graph.commit(code, buffer.prefix);
  if (!hop) {
    // Say which of the two refusals it was: an empty or still-expanding slot, or a
    // tree that belongs to a prefix the buffer has since moved past. The question is
    // about what is *on screen*, so it asks the snapshot — the graph the user is
    // reading outlives its replacement's first frames.
    status.set(
      'idle',
      graph.snapshot().prefix !== buffer.prefix
        ? 'Regenerating — the graph on screen is superseded.'
        : `Nothing bound to ⌥${glyphForCode(code)} yet.`,
    );
    return;
  }

  // One entry on the undo stack, not one per phrase: the press was one decision however
  // many columns of text it inserted (DESIGN.md §11).
  buffer.commit(hop.text);
  window.clearTimeout(debounceTimer);

  // Re-root rather than regenerate. `hop.promoted` holds tokens the model produced past
  // the committed phrase, from a prompt that is now the buffer itself, bit-identically —
  // so they are still exactly valid and the new spine costs no request at all
  // (DESIGN.md §12).
  origin = 'commit';
  scheduler.run(buffer.prefix, buffer.tail, hop.promoted);
}

/**
 * Reverse the user's last action — a whole commit, or a single typed character, whichever
 * it actually was (DESIGN.md §11).
 *
 * The buffer half is the store's: one ordered stack, one entry popped, spliced out of where
 * it is rather than off the caret — so a hop still comes back whole with characters typed
 * after it, and those characters come back first.
 *
 * The graph half is the interesting one. Undo lands on a buffer state the store has *been*
 * this graph for, so the graph that accompanied that state comes back out of its cache
 * rather than off the model — the §12 argument, backwards.
 *
 * Two questions, and they are not the same one. Whether the graph is back is about the
 * screen, and a restore answers it. Whether it still owes a request is about the tree, and
 * `complete` answers that: a tree stashed mid-stream, or one typing had steered onto this
 * prefix rather than grown for it, is back and pressable but not finished, so the
 * regeneration goes behind it. Only a real miss — undone further back than the cache
 * reaches — leaves the graph stale while it waits.
 */
function undo(): void {
  const action = buffer.undo();
  if (!action) {
    // Undoing past the start of a session is a no-op. The user pressing once more than
    // there was history for has not made a mistake, so this says so and stops.
    status.set('idle', 'Nothing to undo.');
    return;
  }

  // Whatever was about to be requested was for the buffer this undo has just left.
  window.clearTimeout(debounceTimer);
  scheduler.cancel();

  const undone = action.kind === 'hop' ? 'Commit taken back' : 'Undone';
  const restored = graph.restore(buffer.prefix, buffer.tail);
  if (restored && graph.complete()) {
    status.set('ok', `${undone} — graph restored from cache, no request`);
    status.clearLatency();
    return;
  }

  // Either nothing was cached this far back, or what was cached is not the finished graph
  // for this buffer. Say which, because they read differently under the fingers: a restored
  // graph is pressable while the regeneration runs behind it, and a miss is not.
  status.set(
    'idle',
    restored ? `${undone} — graph restored, refining behind it.` : `${undone} — regenerating.`,
  );
  schedule(buffer.prefix, 'undo');
}

function schedule(prefix: string, cause = 'typing'): void {
  window.clearTimeout(debounceTimer);
  origin = cause;
  // The buffer moved, so anything in flight is continuing a prefix that no longer
  // exists. Requests are serialized, so leaving it to finish costs more than its own
  // slot — it delays every live request queued behind it, and a run that got as far as
  // its branch expansions has several of those (DESIGN.md §9). Clearing the timer alone
  // only stops the run that hadn't started.
  scheduler.cancel();

  if (prefix.trim().length === 0) {
    graph.clear();
    view.setGhost('');
    status.set('idle', 'Ready');
    status.clearLatency();
    return;
  }

  // Steer the live graph onto the new buffer instead of invalidating it: branches that
  // still prefix-match stay on screen and stay pressable with no round trip, and commit
  // only what has not been typed yet. Blanking on each keystroke — or leaving the whole
  // tree up but refusing it — is the passive-autocomplete flicker the project exists to
  // replace (DESIGN.md §7). The repaint comes from the store, which notifies.
  //
  // Regeneration still runs, behind it. It is debounced so that outrunning the model
  // costs nothing but filtering, and it swaps in only once it has a phrase to show, so
  // nothing under the user's fingers moves while it is in flight.
  graph.filter(prefix, buffer.tail);

  // What the model is asked is the buffer cut back to a boundary its tokenizer agrees with,
  // never the raw prefix: mid-word, the raw prefix tokenizes into a sequence the model has
  // effectively never seen and answers with noise (`prediction/healing.ts`). The characters
  // cut off are handed to the store as `typed`, which is what it already means by them.
  const { prompt, fragment } = healPrompt(prefix);

  // The tail is read again when the timer fires: a forward delete changes it without
  // touching the prefix, so it never announced itself here, and the tree has to open on
  // the buffer as it actually is or its first filter measures against a baseline the
  // buffer has already left.
  debounceTimer = window.setTimeout(() => {
    // Typing inside a word does not move the healed prompt, so the tree on screen is still
    // the tree for it — not superseded, just steered. Re-opening it would discard a valid
    // window and buy an identical one; finish it instead. This is the common case while
    // typing, and it costs no request at all.
    if (graph.prefix === prompt) scheduler.refine();
    else scheduler.run(prompt, buffer.tail, null, fragment);
  }, config.debounceMs);
}

/**
 * Say what first paint cost, and keep the phrase for the tree report to build on.
 *
 * First paint and the finished tree are two different measurements of the same run — the
 * one the user feels immediately and the one the §9 budget is about — so they share a line
 * rather than overwriting each other.
 */
function reportSpine(report: SpineReport): void {
  const prefix = graph.prefix ?? '';
  firstPaint = '';

  if (report.servedModel !== config.model) {
    // LM Studio substitutes the loaded model rather than erroring. Silently swapping a
    // base model for an instruct one shows up as badly placed forks, not as a failure —
    // so say it out loud.
    status.set(
      'error',
      `Server answered with "${report.servedModel}", not "${config.model}".`,
      `Load it with: lms load ${config.model} --gpu max -y`,
    );
    return;
  }

  if (!report.requested) {
    // The §12 payoff, on screen: a commit that cost nothing to follow up.
    firstPaint = 'Re-rooted — spine promoted, no request';
    status.set('ok', firstPaint);
    status.clearLatency();
    return;
  }

  const warm = lastPrompt !== '' && prefix.startsWith(lastPrompt);
  lastPrompt = prefix;

  const generationMs = Math.max(report.totalMs - report.ttftMs, 1);
  firstPaint = report.reRooted
    ? 'Re-rooted — window extended'
    : warm
      ? 'Warm (prefix cache hit)'
      : 'Cold';
  status.set('ok', firstPaint);
  status.showLatency(report.ttftMs, (report.tokens / generationMs) * 1000, warm);
}

/**
 * Report the finished tree — the §9 budget, measured.
 *
 * The claim progressive expansion rests on is that a dozen serialized requests complete
 * inside the 300–500 ms the user spends reading the grid (§8), and that they arrive in an
 * order where the earliest ones are the ones being read. Neither half is self-evident, and
 * both stop being true quietly — a slower model, a deeper grid, an ordering regression —
 * so the timeline goes to the console every run rather than to a profiling pass that never
 * happens. Each entry is one request landing: when, what it bought, and how many slots were
 * pressable once it had.
 *
 * On screen it is one clause appended to what first paint said, because the two together
 * are the sentence: *warm, and the whole grid nine slots deep by 280 ms*.
 */
function reportTree(report: TreeReport): void {
  // A run that spent nothing has nothing to measure, and there are a great many of them:
  // every keystroke inside a word finishes a tree that was already finished. Reporting
  // those would bury the runs that did work in a log of runs that didn't, and would talk
  // over whatever the last real event — a re-root, an undo — put on screen.
  if (report.requests === 0) return;

  const totalMs = Math.round(report.totalMs);
  const timeline = report.timeline
    .map((step) => `${Math.round(step.at)}ms ${step.bought} (${step.live})`)
    .join(' · ');
  console.info(
    `[keyloom] tree after ${origin} — ${totalMs} ms, ${report.requests} requests, ` +
      `${report.live}/${report.slots} slots live${timeline === '' ? '' : ` | ${timeline}`}`,
  );

  // Never over an error. A tree that settled after the server answered with the wrong model
  // did settle, and reporting it would replace the one message that explains the graph.
  if (status.tone === 'error') return;

  const summary = `tree in ${totalMs} ms · ${report.requests} req · ${report.live}/${report.slots} live`;
  status.set('ok', firstPaint === '' ? summary : `${firstPaint} · ${summary}`);
}

function reportError(error: unknown): void {
  // Any stage can fail, including a branch expansion that runs after a good spine is
  // already readable. Repaint from the store rather than blanking the ghost: what the
  // store holds is still exactly what the user may commit, and clearing it would take a
  // valid continuation off the caret while the store went on offering it.
  paint();
  status.clearLatency();

  if (error instanceof PredictionError) {
    status.set('error', error.message, error.hint);
    console.error(`[keyloom] ${error.kind}: ${error.message}`, error.hint ?? '');
  } else {
    status.set('error', 'Unexpected prediction failure.', String(error));
    console.error('[keyloom] unexpected', error);
  }
}

// Inspection handle. Handy for checking fork placement and slot assignment from devtools
// without instrumenting the UI — and for slowing the backend down on purpose, which is the
// only way to watch the scheduler's ordering on a machine where the real one answers in
// 47 ms: set `keyloom.config.slowRequestMs = 400` and every request lands where the eye can
// follow it, hotkeys lighting shallowest-first while the graph stays pressable throughout.
Object.defineProperty(window, 'keyloom', {
  value: {
    config,
    get graph() {
      return graph.snapshot();
    },
  },
});
