/**
 * One change to the buffer's text, in exactly the terms needed to reverse it.
 *
 * Deliberately positional rather than a pair of before/after strings: the whole point of
 * hop-granular undo is that a commit knows precisely which characters it inserted
 * (DESIGN.md §11), and the same three fields say that for a typed character, a `⌫`, a
 * paste and a four-phrase path commit alike.
 */
export interface BufferEdit {
  /** Offset in the buffer the change starts at. */
  at: number;
  /** Characters the change took out. Put back to reverse it. */
  removed: string;
  /** Characters the change put in. Taken back out to reverse it. */
  inserted: string;
  /** Where the caret was before the change — and where reversing it puts it back. */
  caret: number;
}

/**
 * Which kind of action made an edit.
 *
 * `edit` is the user's own hand on the text: a character, a backspace, a forward delete, a
 * paste. `hop` is one keypress committing a whole path, however many phrases that was.
 *
 * The distinction is *not* what undo does — one stack, one action popped, whichever kind it
 * is (DESIGN.md §11). It is what undo says it did, and what a commit is charged as: a hop
 * is one decision, so it goes on the stack as one entry rather than as the twenty
 * characters it inserted.
 */
export type ActionKind = 'edit' | 'hop';

/** An entry on the undo stack: one edit, and the kind of action that made it. */
export interface Action extends BufferEdit {
  kind: ActionKind;
}

/**
 * The text surface a `BufferStore` drives — enough to splice text and read the caret, and
 * nothing about the DOM.
 *
 * `BufferView` satisfies it. The store is named against this rather than against the view
 * so that the undo stack has no opinion about what is rendering the text.
 */
export interface TextSurface {
  /** Text before the caret. */
  readonly prefix: string;
  /** Text after the caret. */
  readonly tail: string;
  readonly caret: number;
  /** Replace `remove` characters at `at` with `insert`, then put the caret at `caret`. */
  splice(at: number, remove: number, insert: string, caret: number): void;
}
