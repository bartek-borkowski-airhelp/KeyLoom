/**
 * What the user did to the text, worked out from the text.
 *
 * The alternative is classifying keydowns, and it does not hold: every way the buffer can
 * change — a character, `⌫`, forward delete, a paste, a drag, a selection replaced, the
 * browser's own `⌘Z` — arrives as one `input` event, and only some of them have a keystroke
 * behind them at all. Diffing records all of them in the same terms, so the undo stack ends
 * up a true history of what happened rather than a list of the keys someone thought to
 * handle (DESIGN.md §11).
 */
import type { BufferEdit } from './types.ts';

/** The text and where the caret was in it, before or after a change. */
export interface TextState {
  text: string;
  caret: number;
}

/**
 * The one edit that turns `before` into `after`, or null if nothing changed.
 *
 * Anchored at the caret, which is what makes it exact rather than merely plausible. A
 * prefix/suffix diff on its own is ambiguous — typing `b` in front of an existing `b` looks
 * exactly like inserting the second one — so the shared suffix is not allowed to reach back
 * past where the caret now is. Whatever changed, it ends there. Typing, backspace and
 * forward delete then all come out at the position the user acted on rather than wherever
 * the text happens to repeat itself.
 *
 * `before.caret` decides nothing about the text; it is carried through as where undo should
 * put the caret back. So the worst a stale one can do is leave the caret a few characters
 * off after an undo, never move the wrong characters. A replaced *selection* is the case
 * where it is knowably imperfect: undo restores the caret to the selection's start and does
 * not restore the selection itself.
 */
export function editBetween(before: TextState, after: TextState): BufferEdit | null {
  let end = 0;
  const maxEnd = Math.min(before.text.length, after.text.length - after.caret);
  while (end < maxEnd && tailChar(before.text, end) === tailChar(after.text, end)) end++;

  let start = 0;
  const maxStart = Math.min(before.text.length, after.text.length) - end;
  while (start < maxStart && before.text[start] === after.text[start]) start++;

  const removed = before.text.slice(start, before.text.length - end);
  const inserted = after.text.slice(start, after.text.length - end);
  // A composition event can fire without the text having moved at all.
  if (removed === '' && inserted === '') return null;

  return {
    at: start,
    removed,
    inserted,
    caret: Math.min(before.caret, before.text.length),
  };
}

function tailChar(text: string, offset: number): string {
  return text[text.length - 1 - offset] ?? '';
}
