/**
 * Owns the request queue: a *serial priority* queue — serial by measurement, prioritised
 * because ordering is then the only lever there is.
 *
 * LM Studio has no continuous batching. Wall time scales linearly with concurrency (1
 * request 77 ms, 3 requests 153 ms, 6 requests 336 ms, 10 requests 467 ms, so ~47 ms per
 * queued request), and a full grid is around a dozen requests. Firing them in parallel
 * would buy nothing but a longer queue, so the cap here is one in flight — literally the
 * `await` in `grow` — and the whole design of this module is about what to spend that one
 * slot on next (DESIGN.md §9).
 *
 * ── Two kinds of work, one slot ──
 *
 * Extending the **window** buys home row. The columns are cut out of one continuous token
 * run, so a single 16-token request usually settles two or three of them at once, and
 * until a column exists nothing in it can be pressed or even shown. Expanding an
 * **off-row branch** buys one hotkey: it turns a candidate token into a readable phrase.
 *
 * They compete for the same slot, so they are ranked against each other rather than run in
 * phases:
 *
 *   1. by the **column** each one serves, shallowest first. A shallow slot is the likelier
 *      press — it is the smaller commitment, it is where the eye starts, and column 4
 *      cannot be evaluated until the three columns to its left have been read.
 *   2. inside a column, the **window** first. It is the home-row node that lives there, and
 *      a column still growing has no readable phrase at all, so finishing it lights the key
 *      under a resting finger before its alternatives light the reaches.
 *   3. then the alternatives, **most probable first**.
 *
 * Which is the interleaving, and it is the whole point of the ordering: draining the window
 * first — asking for columns 3 and 4 before expanding column 1 — spends the user's earliest
 * and most valuable attention on the part of the grid they reach last. The queue is
 * re-derived after every request, because the work moves: a window extension plants columns
 * that did not exist, and typing retires branches that no longer match.
 *
 * ── Nothing blocks ──
 *
 * Every stage publishes into the store as it completes and every hotkey goes live the
 * moment its own node reads as a phrase, so the first home-row phrase is readable at ~13 ms
 * warm and the grid fills in under the cover of the user reading it. A slow backend
 * therefore stretches the tail rather than stalling the instrument: the same requests land
 * in the same order, just further apart, and each one is pressable on arrival.
 * `config.slowRequestMs` exists to make that visible on a machine where the real backend
 * is too fast to see it.
 *
 * ── Cancellation ──
 *
 * The other half of the job, and it is not just tidiness: because requests are serialized,
 * an un-cancelled stale request delays every live one behind it. A superseded run is
 * aborted, and every result is checked against `live()` before it is allowed to touch the
 * store, so nothing a superseded generation produces can reach the graph.
 */
import { config } from '../config.ts';
import type { PredictionSource } from '../prediction/PredictionSource.ts';
import type { PredictionResult } from '../prediction/types.ts';
import type { GraphStore } from './GraphStore.ts';
import { GRID_ROWS, clampDepth, codeForSlot, glyphForCode } from './keymap.ts';
import type { Continuation, PendingExpansion } from './types.ts';

/** What first paint cost. */
export interface SpineReport {
  /** The spine was promoted from a commit rather than requested. */
  reRooted: boolean;
  /**
   * Whether it cost a request at all. False is the §12 payoff on screen: a promoted tail
   * that already reached far enough to fill the grid, so the commit was free to follow.
   * The fields below describe that one request and are meaningless without it.
   */
  requested: boolean;
  ttftMs: number;
  totalMs: number;
  tokens: number;
  servedModel: string;
}

/** One request landing, and what the grid was worth once it had. */
export interface TreeMilestone {
  /** Milliseconds since the run started. */
  at: number;
  /** What it bought: `window→2` for a column, `⌥Y` for a hotkey, `✗` where it came back empty. */
  bought: string;
  /** Slots pressable at that moment. */
  live: number;
}

/**
 * What the whole tree cost, measured rather than assumed.
 *
 * The §9 budget is a claim — a dozen serialized requests, completing inside the 300–500 ms
 * the user spends reading the grid (§8) — and the claim is what the design rests on. So it
 * is instrumented: the timeline says when each hotkey went live, which is the shape the
 * decision record draws by hand, and `live/slots` says how much of the grid the requests
 * actually bought.
 */
export interface TreeReport {
  /** Wall time from the run starting to the last request landing. */
  totalMs: number;
  /** Serialized requests spent. */
  requests: number;
  /** Pressable slots at the end, out of the slots the grid can address. */
  live: number;
  slots: number;
  timeline: TreeMilestone[];
}

export interface SchedulerEvents {
  /** The spine is on screen and its hotkey is live. */
  onSpine?: (report: SpineReport) => void;
  /** Every branch that was going to be expanded has been. */
  onSettled?: (report: TreeReport) => void;
  onError?: (error: unknown) => void;
}

/**
 * A unit of work worth exactly one serialized request.
 *
 * A window task names the column it is paying for rather than the tokens it will ask for,
 * because that is the term it is ranked in: `depth` is what makes it comparable to an
 * expansion.
 */
type Task = { kind: 'window'; depth: number } | ({ kind: 'expansion' } & PendingExpansion);

export class ExpansionScheduler {
  private controller: AbortController | null = null;
  private generation = 0;

  constructor(
    private readonly source: PredictionSource,
    private readonly graph: GraphStore,
    private readonly events: SchedulerEvents = {},
  ) {}

  /**
   * Grow a tree for `prefix`, superseding anything in flight.
   *
   * `tail` is the buffer's text after the caret. The store keeps it as the baseline for
   * telling typed characters from a caret moved over text that was already there.
   *
   * `promoted` is a tail carried over from a commit — an unrelated sense of the word,
   * and a stream of tokens rather than buffer text. When it is present the tree
   * re-roots: the tokens it holds were generated from a prompt that is now the buffer
   * itself, bit-identically, so they are still exactly valid and the spine costs
   * nothing. Only the newly exposed frontier is requested (DESIGN.md §12).
   */
  run(prefix: string, tail: string, promoted?: Continuation | null, typed = ''): void {
    const { signal, live } = this.begin();
    this.graph.open(prefix, tail, promoted, typed);
    void this.grow(signal, live, true);
  }

  /**
   * Finish the tree already on screen, without opening a new one.
   *
   * What typing into an unfinished word asks for. The prompt is healed back to a chunk
   * boundary (`prediction/healing.ts`), so while the user is inside a word that prompt does
   * not move — and a tree grown for a prompt that has not moved is not superseded, it is
   * merely steered. Re-opening it would throw away a window that is still exactly valid and
   * pay for an identical one; the only work left is the frontier the steering exposed, which
   * is what typing surfaces when a candidate the model ranked low turns out to be the word
   * being typed.
   *
   * So: no `open`, no stash, and no announcement — the queue simply picks up whatever the
   * tree still owes, which is nothing at all in the common case.
   */
  refine(): void {
    const { signal, live } = this.begin();
    void this.grow(signal, live, false);
  }

  /** Supersede anything in flight and hand back the liveness test for what replaces it. */
  private begin(): { signal: AbortSignal; live: () => boolean } {
    this.cancel();
    const generation = ++this.generation;
    const controller = new AbortController();
    this.controller = controller;
    return {
      signal: controller.signal,
      live: () => this.generation === generation && !controller.signal.aborted,
    };
  }

  /** Abort whatever is in flight. Nothing queued behind it will start. */
  cancel(): void {
    this.generation++;
    this.controller?.abort();
    this.controller = null;
    // Whatever it left mid-request is owed a request again. Nothing is going to deliver into
    // those slots now, and a slot still marked `expanding` is not merely stuck on screen —
    // it is no longer pending, so the run that replaces this one would skip it. Which is the
    // ordinary path while typing: the next run usually refines this very tree.
    this.graph.releaseExpanding();
  }

  /**
   * Spend requests, best first, until there is nothing left worth spending one on.
   *
   * `announce` marks a run that opened a new tree, and so owes the caller a word about what
   * first paint cost — including the case where it cost nothing, which no request will ever
   * report because no request goes out.
   */
  private async grow(signal: AbortSignal, live: () => boolean, announce: boolean): Promise<void> {
    const started = performance.now();
    const timeline: TreeMilestone[] = [];
    const reRooted = this.graph.reRooted;
    /**
     * Stems already asked for in this run. A request that comes back with no usable phrase
     * hands its branch back as a `candidate`, which is the right state for it — one
     * backspace or one more token can make it worth asking about again — but it also means
     * a queue re-derived from the store would offer the same failure forever. Keyed by stem
     * rather than by slot, so a re-cut that puts a *different* branch in that slot still
     * gets its request.
     */
    const attempted = new Set<string>();
    /**
     * Window requests left: one to open the grid, then `maxSpineExtensions` chances per
     * column to finish it. Scaled by depth because the columns share the one window — a
     * 16-token request usually covers two or three of them, so the ceiling only has to grow
     * with depth for the case where it doesn't.
     */
    let windowBudget = config.maxSpineExtensions * clampDepth(config.maxDepth) + 1;
    let announced = false;
    let requests = 0;

    try {
      while (live()) {
        // Seal the moment the window stops being worth a request — finished, or out of
        // budget. Sealing is what makes a column that ran out mid-phrase readable, so it
        // belongs here and not at the end of the run: the alternatives that follow are
        // reaches away from a home-row key that should already be live.
        if (windowBudget === 0 || this.graph.spineFrontier() === null) this.graph.sealSpine();

        // Nothing has announced first paint and nothing is going to: the tree re-rooted onto
        // a tail that already covered the grid, so the commit was free to follow (§12).
        if (announce && !announced && this.graph.spineFrontier() === null) {
          announced = true;
          this.report(reRooted, null);
        }

        const task = this.next(windowBudget > 0, attempted);
        if (!task) break;

        requests++;
        let bought: string;
        if (task.kind === 'window') {
          windowBudget--;
          const outcome = await this.extendWindow(signal, live);
          if (!live()) return;
          if (!announced) {
            announced = true;
            this.report(reRooted, outcome.result);
          }
          // A stream that returns nothing will return nothing next time either, and a
          // window request that failed outright says the same thing about the next one.
          // Either way the home row is as long as it is going to get; the off-row work
          // still standing is worth doing, so this stops the window rather than the run.
          if (!outcome.grew) windowBudget = 0;
          bought = outcome.grew ? `window→${task.depth}` : `window→${task.depth} ✗`;
        } else {
          attempted.add(task.stem);
          bought = await this.expand(task, signal, live);
          if (!live()) return;
        }

        timeline.push({
          at: performance.now() - started,
          bought,
          live: this.graph.liveSlots(),
        });
      }

      if (!live()) return;
      this.events.onSettled?.({
        totalMs: performance.now() - started,
        requests,
        live: this.graph.liveSlots(),
        slots: GRID_ROWS.length * clampDepth(config.maxDepth),
        timeline,
      });
    } catch (error) {
      if (live()) this.events.onError?.(error);
    }
  }

  /**
   * The best thing to spend the next request on, or null when nothing is worth one.
   *
   * Built fresh each time rather than kept as a list, because the work moves under a run:
   * every window extension plants columns whose alternatives did not exist a request ago.
   */
  private next(windowAffordable: boolean, attempted: Set<string>): Task | null {
    const tasks: Task[] = [];

    const frontier = this.graph.spineFrontier();
    if (windowAffordable && frontier !== null) tasks.push({ kind: 'window', depth: frontier });

    for (const pending of this.graph.pendingExpansions()) {
      if (!attempted.has(pending.stem)) tasks.push({ kind: 'expansion', ...pending });
    }

    let best: Task | null = null;
    for (const task of tasks) if (best === null || outranks(task, best)) best = task;
    return best;
  }

  /**
   * Ask for more window, streaming it into the store token by token.
   *
   * Extending rather than re-requesting is what keeps the prompt prefix append-only, so the
   * KV cache survives and every column past the first is cut out of tokens that were going
   * to be fetched anyway.
   *
   * Reports whether the window actually grew, which is the signal to stop asking: a stream
   * that returned nothing, and a request that failed, are both the end of the home row.
   *
   * Takes no task: there is only ever one window, and what to ask it for is the store's to
   * say. The column on the task is what the request was *ranked* by, not what it fetches.
   */
  private async extendWindow(
    signal: AbortSignal,
    live: () => boolean,
  ): Promise<{ grew: boolean; result: PredictionResult | null }> {
    const prompt = this.graph.extensionPrompt();
    if (prompt === null) return { grew: false, result: null };

    try {
      const result = await this.source.predict(prompt, {
        signal,
        onChunk: ({ token }) => {
          if (live()) this.graph.appendSpineToken(token);
        },
      });
      return { grew: live() && result.tokens.length > 0, result };
    } catch (error) {
      if (!live()) return { grew: false, result: null };
      // The spine already on screen is still exactly valid — this only means it will not
      // get any longer. Say so and let the frontier close; the off-row branches of the
      // columns that did land are still worth their requests.
      this.events.onError?.(error);
      return { grew: false, result: null };
    }
  }

  /** Turn one candidate token into a readable phrase, and light its hotkey. */
  private async expand(
    task: Extract<Task, { kind: 'expansion' }>,
    signal: AbortSignal,
    live: () => boolean,
  ): Promise<string> {
    const key = `⌥${glyphForCode(codeForSlot(task.slot) ?? '')}`;
    this.graph.markExpanding(task.slot);

    try {
      const result = await this.source.predict(task.stem, { signal });
      if (!live()) return key;

      if (result.tokens.length === 0) {
        this.graph.failExpansion(task.slot);
        return `${key} ✗`;
      }
      // A request can land in full and still buy nothing: a window that closed before it
      // reached a word boundary leaves only the opening fragment, and a fragment is not
      // something the slot may show or the key may commit. The timeline says so, because
      // a request spent is not the same fact as a slot bought.
      const lit = this.graph.resolveExpansion(task.slot, {
        prompt: task.stem,
        tokens: result.tokens,
      });
      return lit ? key : `${key} ✗`;
    } catch (error) {
      if (!live()) return key;
      // One runner-up's request failing says nothing about the next one's, and it says
      // nothing about the spine, which is already on screen. Unwinding here would leave
      // this slot stuck `expanding` — pulsing `…` at a hotkey that can never fire — and
      // abandon the rest of the frontier. Hand the slot back and carry on down the queue.
      this.graph.failExpansion(task.slot);
      this.events.onError?.(error);
      return `${key} ✗`;
    }
  }

  private report(
    reRooted: boolean,
    result: PredictionResult | null,
  ): void {
    this.events.onSpine?.({
      reRooted,
      requested: result !== null,
      ttftMs: result?.ttftMs ?? 0,
      totalMs: result?.totalMs ?? 0,
      tokens: result?.tokens.length ?? 0,
      // A spine that cost no request saw no server, so nothing contradicts the config.
      servedModel: result?.servedModel ?? config.model,
    });
  }
}

/** Whether `task` should be spent on before `rival`. See the ordering in the header. */
function outranks(task: Task, rival: Task): boolean {
  if (depthOf(task) !== depthOf(rival)) return depthOf(task) < depthOf(rival);
  if (task.kind !== rival.kind) return task.kind === 'window';
  if (task.kind === 'window' || rival.kind === 'window') return false;
  return task.probability > rival.probability;
}

function depthOf(task: Task): number {
  return task.kind === 'window' ? task.depth : task.slot.depth;
}
