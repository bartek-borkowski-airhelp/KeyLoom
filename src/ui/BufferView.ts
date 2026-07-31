/**
 * The buffer, plus inline ghost text at the caret.
 *
 * A `<textarea>` can't render styled text inside itself, so this is the standard
 * mirror technique: a transparent textarea (with a visible caret) sits over a div
 * that renders the same text with the ghost spliced in at the caret offset. The two
 * layers share a font and box model, so they line up exactly.
 *
 * Nothing here knows about the model. It reports what changed and renders whatever ghost
 * text it is handed; `BufferStore` decides what the changes mean.
 */
import { editBetween } from '../buffer/diff.ts';
import type { BufferEdit } from '../buffer/types.ts';

export interface BufferViewEvents {
  /** Fired whenever the text before the caret changes. */
  onPrefixChange: (prefix: string) => void;
  /**
   * Fired once per edit the user made by hand, before the prefix change it caused.
   *
   * One event per edit is one event per user action, which is the granularity the undo
   * stack needs (DESIGN.md §11).
   */
  onEdit: (edit: BufferEdit) => void;
}

export class BufferView {
  private readonly textarea: HTMLTextAreaElement;
  private readonly mirror: HTMLDivElement;
  private ghost = '';
  private lastPrefix = '';
  /** The text as of the last time it was looked at — the left side of the next diff. */
  private lastValue = '';
  /**
   * The caret as of the last time it was looked at.
   *
   * Read only to say where an edit *started*, since `selectionStart` during an `input`
   * event is already past it. It never decides what text an edit changed — that comes out
   * of the diff — so the worst a stale value can do is put the caret back a few characters
   * off after an undo.
   */
  private lastCaret = 0;

  constructor(root: HTMLElement, private readonly events: BufferViewEvents) {
    const shell = document.createElement('div');
    shell.className = 'buffer';

    this.mirror = document.createElement('div');
    this.mirror.className = 'buffer__mirror';
    this.mirror.setAttribute('aria-hidden', 'true');

    this.textarea = document.createElement('textarea');
    this.textarea.className = 'buffer__input';
    this.textarea.spellcheck = false;
    this.textarea.autocapitalize = 'off';
    this.textarea.setAttribute('autocomplete', 'off');
    this.textarea.setAttribute('aria-label', 'Composition buffer');
    this.textarea.placeholder = 'Start typing…';

    shell.append(this.mirror, this.textarea);
    root.append(shell);

    // The edit is reported before the prefix change it caused, so the undo stack has the
    // action on it by the time anything reacts to the buffer having moved.
    this.textarea.addEventListener('input', () => {
      this.report();
      this.sync();
    });
    // `selectionchange` catches caret moves that `input` misses (arrows, clicks).
    this.textarea.addEventListener('selectionchange', () => this.sync());
    this.textarea.addEventListener('keyup', () => this.sync());
    this.textarea.addEventListener('click', () => this.sync());

    this.render();
  }

  focus(): void {
    this.textarea.focus();
  }

  /** Text before the caret — the prompt prefix. */
  get prefix(): string {
    return this.textarea.value.slice(0, this.caret);
  }

  /**
   * Text after the caret.
   *
   * Typing at the caret leaves it untouched, and nothing else does: a caret move, a
   * deletion, an edit behind the caret all change it. That is what tells forward typing
   * apart from a caret that merely walked over text which was already there — the two
   * are indistinguishable from `prefix` alone, and the graph has to know the difference
   * before it treats characters as typed into a tree.
   */
  get tail(): string {
    return this.textarea.value.slice(this.caret);
  }

  get caret(): number {
    return this.textarea.selectionStart ?? this.textarea.value.length;
  }

  /** Replace the ghost continuation. Pass `''` to clear it. */
  setGhost(ghost: string): void {
    if (ghost === this.ghost) return;
    this.ghost = ghost;
    this.render();
  }

  /**
   * Replace `remove` characters at `at` with `insert`, then put the caret at `caret`.
   *
   * The one way the app changes the text itself, and general on purpose: committing a hop
   * and undoing one are the same operation in opposite directions, and an undo has to be
   * able to cut a hop out from *where it is* rather than from the caret, since the user may
   * have typed after it.
   *
   * Announces nothing — not the edit and not the prefix change. Every caller is the app
   * acting on an intent it already knows, and it has a better answer for what the graph
   * should do next than the regeneration a prefix change kicks off (DESIGN.md §11, §12).
   * That is also what keeps a programmatic change off the undo stack twice: the stack is
   * written by the action, not by the splice that carried it out.
   */
  splice(at: number, remove: number, insert: string, caret: number): void {
    const value = this.textarea.value;

    this.textarea.value = value.slice(0, at) + insert + value.slice(at + remove);
    this.textarea.setSelectionRange(caret, caret);

    // Programmatic changes fire no `input` event, so the diff baseline has to be moved
    // here or the user's next keystroke would be reported as this splice as well.
    this.lastValue = this.textarea.value;
    this.lastCaret = caret;

    // The ghost described the continuation of a caret that has just moved — after a commit
    // part of it is in the buffer already, after an undo it continues text that is gone.
    // Either way, clear it rather than leave it duplicating or contradicting the text; the
    // graph puts the right one back within a frame.
    this.ghost = '';
    this.lastPrefix = this.prefix;
    this.render();
  }

  /**
   * Report what the user just did to the text.
   *
   * One `input` event is one edit is one user action, which is the granularity the undo
   * stack needs (DESIGN.md §11). What the edit *was* comes out of `editBetween` rather than
   * out of the event, so a paste and a drag are recorded as faithfully as a keystroke.
   */
  private report(): void {
    const before = { text: this.lastValue, caret: this.lastCaret };
    const after = { text: this.textarea.value, caret: this.caret };
    this.lastValue = after.text;

    const edit = editBetween(before, after);
    if (edit) this.events.onEdit(edit);
  }

  private sync(): void {
    const prefix = this.prefix;
    const changed = prefix !== this.lastPrefix;

    // A ghost is only valid at the caret it was generated for. Typing forward keeps
    // it contiguous, so it survives — blanking on every keystroke is the flicker the
    // design rejects (DESIGN.md §7). Anything else — a caret jump, a deletion, an
    // edit behind the caret — would splice the old continuation into the middle of
    // the sentence, so drop it and wait for the replacement to stream in.
    if (changed && !prefix.startsWith(this.lastPrefix)) this.ghost = '';

    this.render();
    this.lastCaret = this.caret;

    // Only announce real changes. `keyup`/`click`/`selectionchange` all fire for
    // things that leave the prefix alone (a bare shift, a click that doesn't move
    // the caret), and each announcement aborts the live request.
    if (!changed) return;
    this.lastPrefix = prefix;
    this.events.onPrefixChange(prefix);
  }

  private render(): void {
    const value = this.textarea.value;
    const caret = this.caret;

    this.mirror.replaceChildren(
      text(value.slice(0, caret)),
      ghostSpan(this.ghost),
      text(value.slice(caret)),
      // A trailing newline in a textarea renders an extra line the mirror would
      // otherwise drop, throwing the two layers out of alignment.
      text(value.endsWith('\n') ? ' ' : ''),
    );
  }
}

function text(content: string): Text {
  return document.createTextNode(content);
}

function ghostSpan(content: string): HTMLElement {
  const span = document.createElement('span');
  span.className = 'buffer__ghost';
  span.textContent = content;
  return span;
}
