/**
 * Classifies keydowns and dispatches. Owns no state.
 *
 * Everything here is bound on `event.code` and nothing on `event.key`, because on
 * macOS `⌥`+letter produces dead keys and symbols rather than letters: `⌥n` is a
 * combining tilde, `⌥,` is `≤`, `⌥h` is `˙`. `event.key` reports those, so it cannot
 * say which physical key was pressed. `event.code` names the key itself.
 *
 * Every recognised chord calls `preventDefault()` — without it the browser inserts the
 * dead key into the textarea alongside the committed phrase.
 *
 * `⌘` is deliberately unreachable from here: `⌘W`, `⌘T` and `⌘`+digit cannot be
 * intercepted in a browser tab, so binding them would produce chords that work
 * everywhere except where they matter (DESIGN.md §2).
 */
import { slotForCode } from '../graph/keymap.ts';

export interface InputRouterEvents {
  /** `⌥`+grid key: commit the node in that slot, if a node is bound there. */
  onCommit: (code: string) => void;
  /**
   * `⌥⌫`: reverse the user's last action, whichever kind it was — a whole commit, however
   * many phrases it inserted, or a single typed character.
   *
   * A hop is one decision that inserted many characters — at depth 4, four phrases of
   * them — so character-level undo is the wrong granularity for reversing it
   * (DESIGN.md §11). Hops and typed characters still share one ordered stack, so this
   * always removes what the user actually did last rather than the last thing of one
   * favoured kind.
   *
   * Plain `⌫` is deliberately left alone and still deletes one character; a backspace that
   * sometimes removes six words is a backspace you cannot trust. macOS would delete the
   * previous word here, so this chord must be prevented whether or not there is anything
   * left to undo.
   */
  onUndo: () => void;
}

export class InputRouter {
  constructor(target: HTMLElement | Document, events: InputRouterEvents) {
    target.addEventListener('keydown', (event) => {
      if (!(event instanceof KeyboardEvent)) return;
      // `⌥` alone. `⌘⌥` and `⌃⌥` are other people's chords, so they pass through.
      if (!event.altKey || event.metaKey || event.ctrlKey) return;

      if (event.code === 'Backspace') {
        event.preventDefault();
        events.onUndo();
        return;
      }

      if (!slotForCode(event.code)) return;

      event.preventDefault();
      events.onCommit(event.code);
    });
  }
}
