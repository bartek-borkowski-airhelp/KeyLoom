/**
 * Owns the request queue, and it is a *serial* queue by measurement, not by taste.
 *
 * LM Studio has no continuous batching — wall time scales linearly with concurrency
 * (1 request 77 ms, 3 requests 153 ms, 6 requests 336 ms, 10 requests 467 ms, so
 * ~47 ms per queued request). Firing expansions in parallel buys nothing; ordering is
 * the only lever there is, so request slots are treated as a scarce serial resource
 * (DESIGN.md §9).
 *
 * The order:
 *
 *   1. the spine window — one request, or none at all when a commit promoted a tail into
 *      it. This is the *whole home row*: the columns are cut out of one continuous token
 *      run, so column 2 onward costs no request of its own
 *   2. extend that window while it is still short of a phrase, or short of a column
 *   3. the off-row alternatives, shallowest column first and most probable first within
 *      a column, each lighting its hotkey as it lands
 *
 * Nothing blocks: every stage publishes into the store as it completes, so the first
 * home-row phrase is readable at ~13 ms warm and the rest of the grid fills in under the
 * cover of the user reading it. Sequential and naive is deliberate for this slice —
 * interleaving the window with the expansions, and prioritising across depths rather than
 * walking them in order, is issue #6. `maxDepth: 1` remains the configuration to fall back
 * to (DESIGN.md §13), and it reduces to exactly the ordering above with one column.
 *
 * Cancellation is the other half of the job. Because requests are serialized, an
 * un-cancelled stale request delays every live one behind it, so a superseded run is
 * aborted rather than left to finish.
 */
import { config } from '../config.ts';
import type { PredictionSource } from '../prediction/PredictionSource.ts';
import type { GraphStore } from './GraphStore.ts';
import { clampDepth } from './keymap.ts';
import type { Continuation } from './types.ts';

/** What the spine cost. `requests: 0` is a re-root: the tail was already valid. */
export interface SpineReport {
  reRooted: boolean;
  requests: number;
  ttftMs: number;
  totalMs: number;
  tokens: number;
  servedModel: string;
}

export interface SchedulerEvents {
  /** The spine is on screen and its hotkey is live. */
  onSpine?: (report: SpineReport) => void;
  /** Every branch that was going to be expanded has been. */
  onSettled?: () => void;
  onError?: (error: unknown) => void;
}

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
   * So: no `open`, no stash, no re-request of the spine — the window is extended only if it
   * was short of one, exactly as it would have been had nobody typed.
   */
  refine(): void {
    const { signal, live } = this.begin();
    void this.grow(signal, live, this.graph.needsMoreSpine());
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
  }

  private async grow(signal: AbortSignal, live: () => boolean, spine: boolean): Promise<void> {
    try {
      // A tree that is already sealed has no spine stage to run, and reporting one would
      // put "no request" in the status bar for a run that never asked a question.
      if (spine) await this.growSpine(signal, live);
      if (!live()) return;

      for (const slot of this.graph.pendingExpansions()) {
        if (!live()) return;
        const prompt = this.graph.expansionPrompt(slot);
        if (prompt === null) continue;

        this.graph.markExpanding(slot);
        try {
          const result = await this.source.predict(prompt, { signal });
          if (!live()) return;

          if (result.tokens.length === 0) this.graph.failExpansion(slot);
          else this.graph.resolveExpansion(slot, { prompt, tokens: result.tokens });
        } catch (error) {
          if (!live()) return;
          // One runner-up's request failing says nothing about the next one's, and it
          // says nothing about the spine, which is already on screen. Unwinding here
          // would leave this slot stuck `expanding` — pulsing `…` at a hotkey that can
          // never fire — and abandon the rest of the frontier. Hand the slot back and
          // carry on down it.
          this.graph.failExpansion(slot);
          this.events.onError?.(error);
        }
      }

      if (live()) this.events.onSettled?.();
    } catch (error) {
      if (live()) this.events.onError?.(error);
    }
  }

  /**
   * Paint the home row, requesting only as much as it takes.
   *
   * A promoted tail may already carry whole phrases, in which case no request goes out at
   * all — as many columns as its tokens reach come for free. It may instead run out
   * mid-phrase, or before the grid's last column — as a fresh window can too — and then
   * the window is *extended* rather than re-requested, because appending keeps the prompt
   * prefix append-only and the KV cache intact. One window feeds every column, so a
   * deeper grid asks for more tokens, not for more requests.
   */
  private async growSpine(signal: AbortSignal, live: () => boolean): Promise<void> {
    const reRooted = this.graph.reRooted;
    let ttftMs = 0;
    let totalMs = 0;
    let tokens = 0;
    let servedModel: string = config.model;
    // One request to open the window, then `maxSpineExtensions` chances per column to
    // finish the phrases inside it. Scaled by depth because the columns share the one
    // window: a 16-token request usually covers two or three of them, so the ceiling only
    // has to grow with depth for the case where it doesn't — and at `maxDepth: 1` it is
    // exactly the ceiling a single phrase always had.
    const extensions = config.maxSpineExtensions * clampDepth(config.maxDepth);
    let requests = 0;

    while (this.graph.needsMoreSpine() && requests <= extensions) {
      const prompt = this.graph.extensionPrompt();
      if (prompt === null) return;

      const result = await this.source.predict(prompt, {
        signal,
        onChunk: ({ token }) => {
          if (live()) this.graph.appendSpineToken(token);
        },
      });
      if (!live()) return;

      if (requests === 0) ttftMs = result.ttftMs;
      totalMs += result.totalMs;
      tokens += result.tokens.length;
      servedModel = result.servedModel;
      requests++;

      // A stream that returns nothing will return nothing next time either.
      if (result.tokens.length === 0) break;
    }

    this.graph.sealSpine();
    this.events.onSpine?.({ reRooted, requests, ttftMs, totalMs, tokens, servedModel });
  }
}
