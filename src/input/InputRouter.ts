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
}

export class InputRouter {
  constructor(target: HTMLElement | Document, events: InputRouterEvents) {
    target.addEventListener('keydown', (event) => {
      if (!(event instanceof KeyboardEvent)) return;
      // `⌥` alone. `⌘⌥` and `⌃⌥` are other people's chords, so they pass through.
      if (!event.altKey || event.metaKey || event.ctrlKey) return;
      if (!slotForCode(event.code)) return;

      event.preventDefault();
      events.onCommit(event.code);
    });
  }
}
