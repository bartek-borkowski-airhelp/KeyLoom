import type { PredictedToken } from '../prediction/types.ts';

/** Vertical position in the grid. `spine` is the greedy path, on the home row. */
export type SlotRow = 'upper' | 'spine' | 'lower';

/**
 * A fixed position in the grid. Depth is the column, i.e. how far right — and since a
 * column is one hop, also how many hops this slot's key commits.
 */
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
   * Exactly the characters this node still appends to the buffer — verbatim model
   * output, leading space and all. Never normalised: the buffer has to stay
   * bit-identical to the prompt the model saw, or both the KV cache and re-rooting
   * break (DESIGN.md §12). Empty until `ready`.
   *
   * The *whole path* from the root, not just this node's own phrase: one keypress commits
   * every home-row node to its left as well as this one (DESIGN.md §8), so at depth 3
   * this is three phrases' worth of text.
   *
   * "Still" is the filtering part: what the user has already typed of this node's own
   * text is in `consumed` and has come off the front (DESIGN.md §7).
   */
  text: string;
  /**
   * What the cell shows: this node's *own* phrase — one hop's worth — rather than the
   * whole of `text`. The rest of the path is the home-row cells to its left, on screen
   * already, which is what the grid geometry is for; printing it in every cell would
   * repeat the first column's words in all four of them.
   *
   * Also differs from `text` in dropping the leading space, and in carrying a part-typed
   * word into `carried` so the label reads as a whole word rather than the subword
   * fragment the model produced.
   */
  label: string;
  /** Characters already in the buffer that the label needs to be readable. */
  carried: string;
  /**
   * How much of this node's own text the user has already typed — the consumed-prefix
   * offset (DESIGN.md §7). The node survived because it still prefix-matches this, and
   * `text` is only the remainder past it. Uniform across surviving nodes, since they
   * all continue the same buffer prefix, but it is a fact about the node: it is what
   * makes the node pressable for a buffer its own tree never saw.
   */
  consumed: string;
  /** `event.code` that commits this node, and the glyph on that physical key. */
  code: string;
  glyph: string;
}

/**
 * A branch still waiting for the request that turns its opening token into a readable
 * phrase — one unit of work for the scheduler, with what it needs to price it.
 *
 * The stem travels with the slot rather than being looked up again, because it is the
 * branch's identity: a re-cut can retire a branch and put a different one in the same slot
 * while a request is in flight, and the reply is matched against the stem it was asked for
 * (DESIGN.md §9).
 */
export interface PendingExpansion {
  slot: Slot;
  /** The absolute prompt this branch's phrase continues. */
  stem: string;
  /** What the model gave this branch's opening token at the fork it came from. */
  probability: number;
}

export interface GraphSnapshot {
  /**
   * The buffer prefix these nodes continue. Nodes are only valid for this prefix.
   *
   * This is the tree's own prefix *plus* whatever the user has since typed into it, so
   * a filtered tree reports the prefix it has been steered onto rather than the one it
   * was generated for — which is exactly why it goes on reading as live and pressable
   * while its replacement is still in flight (DESIGN.md §7).
   */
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
