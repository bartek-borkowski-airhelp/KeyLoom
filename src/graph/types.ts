import type { PredictedToken } from '../prediction/types.ts';

/** Vertical position in the grid. `spine` is the greedy path, on the home row. */
export type SlotRow = 'upper' | 'spine' | 'lower';

/** A fixed position in the grid. Depth is the column, i.e. how far right. */
export interface Slot {
  depth: number;
  row: SlotRow;
}

/**
 * `candidate` — the model named this branch but it is still a raw token, so it has no
 * readable label and no hotkey. `expanding` — a request is turning it into a phrase.
 * `ready` — it reads as a phrase and its hotkey is live.
 *
 * The invariant the whole instrument rests on: a hotkey binds only to `ready`. A
 * keypress must commit exactly the text the user could read in that slot
 * (DESIGN.md §9).
 */
export type NodeStatus = 'candidate' | 'expanding' | 'ready';

/** Tokens the model produced, together with the exact prompt they continue. */
export interface Continuation {
  prompt: string;
  tokens: PredictedToken[];
}

export interface GraphNode {
  slot: Slot;
  status: NodeStatus;
  /**
   * Exactly the characters this node appends to the buffer — verbatim model output,
   * leading space and all. Never normalised: the buffer has to stay bit-identical to
   * the prompt the model saw, or both the KV cache and re-rooting break
   * (DESIGN.md §12). Empty until `ready`.
   */
  text: string;
  /**
   * `text` as shown. Differs from `text` in two ways, both display-only: the leading
   * space is dropped, and when the branch completes a word the user was part-way
   * through typing, the typed part is carried into `carried` so the label reads as a
   * whole word instead of a subword fragment.
   */
  label: string;
  /** Characters already in the buffer that the label needs to be readable. */
  carried: string;
  /** `event.code` that commits this node, and the glyph on that physical key. */
  code: string;
  glyph: string;
}

export interface GraphSnapshot {
  /** The buffer prefix these nodes continue. Nodes are only valid for this prefix. */
  prefix: string;
  /** Columns to render. Empty slots inside it stay empty (DESIGN.md §10). */
  depth: number;
  nodes: GraphNode[];
  /** The spine phrase, shown inline at the caret — what `⌥h` would commit. */
  ghost: string;
  /** True while nothing has been generated for this prefix yet. */
  empty: boolean;
}

/** What a committed keypress inserted, and the tree it left behind. */
export interface Hop {
  /** Verbatim text appended to the buffer. */
  text: string;
  /**
   * Tokens the model had already produced past this node's phrase. They continue
   * `buffer + text`, which is now the buffer itself — so they are still exactly valid
   * and get promoted rather than regenerated (DESIGN.md §12). Null when the node's
   * stream stopped at the phrase, leaving nothing to promote.
   */
  promoted: Continuation | null;
}
