/**
 * The buffer, plus inline ghost text at the caret.
 *
 * A `<textarea>` can't render styled text inside itself, so this is the standard
 * mirror technique: a transparent textarea (with a visible caret) sits over a div
 * that renders the same text with the ghost spliced in at the caret offset. The two
 * layers share a font and box model, so they line up exactly.
 *
 * Nothing here knows about the model. It reports caret-prefix changes and renders
 * whatever ghost text it is handed.
 */
export interface BufferViewEvents {
  /** Fired whenever the text before the caret changes. */
  onPrefixChange: (prefix: string) => void;
}

export class BufferView {
  private readonly textarea: HTMLTextAreaElement;
  private readonly mirror: HTMLDivElement;
  private ghost = '';
  private lastPrefix = '';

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

    // `selectionchange` catches caret moves that `input` misses (arrows, clicks).
    this.textarea.addEventListener('input', () => this.sync());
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

  /** Replace the ghost continuation. Pass `''` to clear it. */
  setGhost(ghost: string): void {
    if (ghost === this.ghost) return;
    this.ghost = ghost;
    this.render();
  }

  /**
   * Insert committed text at the caret.
   *
   * `text` goes in exactly as given — the caller has already decided what the hop
   * commits, and the buffer has to end up bit-identical to the prompt the model saw
   * (DESIGN.md §12).
   *
   * No prefix change is announced. A commit re-roots the tree rather than regenerating
   * it, so the caller drives what happens next; announcing here would kick off the
   * regeneration that re-rooting exists to avoid.
   */
  insert(text: string): void {
    const caret = this.caret;
    const value = this.textarea.value;

    this.textarea.value = value.slice(0, caret) + text + value.slice(caret);
    const moved = caret + text.length;
    this.textarea.setSelectionRange(moved, moved);

    // The ghost described the continuation of the *old* prefix, and part of it has now
    // been committed. Clear it rather than leave the committed words duplicated at the
    // caret; the re-rooted spine replaces it within a frame.
    this.ghost = '';
    this.lastPrefix = this.prefix;
    this.render();
  }

  /**
   * Take `count` characters back off the caret — the mirror image of `insert`, and used
   * for exactly one thing: removing a whole hop in one action (DESIGN.md §11).
   *
   * Announces nothing, for the same reason `insert` doesn't: the caller decides what the
   * graph does next, and it has a better answer than a regeneration.
   */
  remove(count: number): void {
    const caret = this.caret;
    const value = this.textarea.value;
    const moved = Math.max(caret - count, 0);

    this.textarea.value = value.slice(0, moved) + value.slice(caret);
    this.textarea.setSelectionRange(moved, moved);

    // The ghost continued the text that has just been removed, so it describes a caret
    // that no longer exists.
    this.ghost = '';
    this.lastPrefix = this.prefix;
    this.render();
  }

  private get caret(): number {
    return this.textarea.selectionStart ?? this.textarea.value.length;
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
