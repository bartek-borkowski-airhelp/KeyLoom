/**
 * The positional grid: keyboard column = graph depth, keyboard row = vertical
 * position (DESIGN.md §10). The graph renders right of the buffer, so it's the right
 * hand, held under left `⌥`.
 *
 *   depth →  1     2     3     4
 *   upper    Y     U     I     O
 *   spine    H     J     K     L      ← the greedy path, under resting fingers
 *   lower    N     M     ,     .
 *
 * Depth is *sequence*: a column is one hop, and a key commits every home-row node to its
 * left and then its own. So rolling `h→j→k→l` walks the default continuation outward,
 * which is the isomorphism the project is named for.
 *
 * Two rules this module exists to enforce:
 *
 * **A key's meaning is its slot, never its content.** Bindings are derived from
 * position alone, so a key means the same spatial location no matter how the text
 * churns. That is what makes muscle memory possible at all under whole-tree
 * addressing (DESIGN.md §8), and it is why an empty slot must stay empty rather than
 * being back-filled from the next branch along.
 *
 * **The greedy spine occupies the home row,** so the model's most likely continuation
 * sits under resting fingers and diverging from it is a deliberate reach.
 *
 * Bindings are on `event.code`, never `event.key`. On macOS `⌥`+letter emits dead
 * keys and symbols — `⌥n` is a combining tilde, `⌥,` is `≤` — so `event.key` cannot
 * identify the physical key that was pressed. `⌘` is avoided entirely: `⌘W`/`⌘T` and
 * friends cannot be intercepted in a browser tab.
 */
import type { Slot, SlotRow } from './types.ts';

/** Top to bottom, as they sit on the keyboard and in the graph. */
export const GRID_ROWS: readonly SlotRow[] = ['upper', 'spine', 'lower'];

/** Columns available. Depth beyond this has no key, so it cannot be committed. */
export const MAX_GRID_DEPTH = 4;

/**
 * Columns the grid can actually address, given a configured depth.
 *
 * The keyboard is the hard limit: a node in a fifth column would be readable and
 * unpressable, which is worse than absent. So `config.maxDepth` is a request and this is
 * the answer — every module that walks columns asks here rather than reading the config
 * directly, and depth pruning stays one rule in one place (DESIGN.md §10).
 */
export function clampDepth(depth: number): number {
  return Math.min(Math.max(Math.floor(depth), 1), MAX_GRID_DEPTH);
}

const CODES: Record<SlotRow, readonly string[]> = {
  upper: ['KeyY', 'KeyU', 'KeyI', 'KeyO'],
  spine: ['KeyH', 'KeyJ', 'KeyK', 'KeyL'],
  lower: ['KeyN', 'KeyM', 'Comma', 'Period'],
};

/** How a code is written on the key — the badge shown on a node. */
const GLYPHS: Record<string, string> = { Comma: ',', Period: '.' };

export function codeForSlot(slot: Slot): string | null {
  if (slot.depth < 1 || slot.depth > MAX_GRID_DEPTH) return null;
  return CODES[slot.row][slot.depth - 1] ?? null;
}

export function slotForCode(code: string): Slot | null {
  for (const row of GRID_ROWS) {
    const depth = CODES[row].indexOf(code);
    if (depth !== -1) return { depth: depth + 1, row };
  }
  return null;
}

/** The glyph on the physical key. Derived from the code, since `event.key` lies. */
export function glyphForCode(code: string): string {
  return GLYPHS[code] ?? code.replace(/^Key/, '');
}

export function slotKey(slot: Slot): string {
  return `d${slot.depth}:${slot.row}`;
}
