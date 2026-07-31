/**
 * The text, and the one ordered stack that reverses what has happened to it.
 *
 * Single source of truth for what the user has actually committed. It holds no DOM — it
 * drives a `TextSurface` — and it knows nothing about the model or the graph.
 *
 * **One stack, both kinds of action.** A hop and a typed character go on the same stack in
 * the order they happened, so undo reverses the user's most recent action whichever kind it
 * was, and an interleaved run of typing and hopping unwinds in true reverse order
 * (DESIGN.md §11). Two stacks could not do that: they would have to guess which one to pop,
 * and every guess is a case where undo removes text the user did not last touch.
 *
 * **A hop is one entry, a character is one entry.** Not by counting characters — a depth-4
 * press inserts four phrases and is still one decision, so it comes back off in one action.
 * Nothing here coalesces runs of typing either: grouping edits by heuristic is exactly what
 * native browser undo was rejected for (DESIGN.md §11), so one action in is one action out,
 * and `BufferView` decides what one action is by watching the text rather than the keys.
 *
 * **Undo is exact, not reconstructive.** Every entry carries the offset it changed and both
 * sides of the change, so reversing it is a splice rather than a re-derivation. That is what
 * lets a hop be taken back from under text typed after it: the hop's characters are removed
 * from where they actually are, not from the caret.
 */
import type { Action, BufferEdit, TextSurface } from './types.ts';

export class BufferStore {
  /** Oldest first. The top is the user's most recent action, of either kind. */
  private readonly actions: Action[] = [];

  constructor(private readonly surface: TextSurface) {}

  /** Text before the caret — the prompt prefix. */
  get prefix(): string {
    return this.surface.prefix;
  }

  /** Text after the caret. What tells forward typing from a caret moved over old text. */
  get tail(): string {
    return this.surface.tail;
  }

  /**
   * Record an edit the user made by hand.
   *
   * The text has already changed by the time this is called — the surface reports what
   * happened rather than asking permission — so this only files it. Which is what keeps
   * plain `⌫` a plain backspace: it deletes its one character natively, and lands on the
   * shared stack as one entry with no special case anywhere.
   */
  record(edit: BufferEdit): void {
    this.actions.push({ ...edit, kind: 'edit' });
  }

  /**
   * Insert a committed hop at the caret and file it as one action.
   *
   * `text` goes in exactly as given: the buffer has to end up bit-identical to the prompt
   * the model saw, or both the KV cache and re-rooting break (DESIGN.md §12).
   */
  commit(text: string): void {
    const at = this.surface.caret;
    this.surface.splice(at, 0, text, at + text.length);
    this.actions.push({ at, removed: '', inserted: text, caret: at, kind: 'hop' });
  }

  /**
   * Reverse the most recent action and return it, or null if there is nothing left.
   *
   * Null rather than a throw: undoing past the start of a session is a no-op, because the
   * user pressing `⌥⌫` once more than there was history for has not made a mistake.
   *
   * The action is returned rather than swallowed because reversing the text is only half of
   * it — the caller has a graph to put back, and the entry says which buffer state it should
   * be the graph for.
   */
  undo(): Action | null {
    const action = this.actions.pop();
    if (!action) return null;

    this.surface.splice(action.at, action.inserted.length, action.removed, action.caret);
    return action;
  }
}
