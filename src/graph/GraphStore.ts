/**
 * The tree: which node sits in which slot, what each one would commit, and how far
 * along each one is. Single source of truth for everything the graph renders and for
 * everything a hotkey is allowed to do.
 *
 * It holds no HTTP and starts no requests — `ExpansionScheduler` feeds it. Input
 * mutates it, generation results mutate it, and it renders; nothing reads the model
 * directly.
 *
 * Five things here carry the instrument:
 *
 * **A tree belongs to a prefix.** Every node describes a continuation of one exact
 * buffer prefix, so `prefix` is stored alongside them and every lookup is checked
 * against the buffer's current prefix. That is what makes "a hotkey never binds to a
 * stale node" a single comparison rather than a discipline.
 *
 * **A column is a hop; a row is a phrasing of it.** The grid has three rows, so a column
 * holds one greedy node and at most two alternatives *to that same node* — which is what
 * a column is: the three ways this one hop could go. Depth is therefore sequence rather
 * than fan-out. Column 2 holds the continuations of column 1's home-row node, column 3
 * the continuations of column 2's, and a node's text is the whole path to it: every
 * home-row node to its left, then its own phrase. One keypress commits all of it
 * (DESIGN.md §8, and the timeline in §9 — "children of fork 1 → ⌥j, ⌥u, ⌥m").
 *
 * That is also the whole of the pruning rule, and it is positional rather than
 * arbitrary: the grid can address 3×`maxDepth` nodes, so the tree generated is exactly
 * the one the grid can address. Width is pruned to the two most probable alternatives at
 * each hop (`maxSiblings`), depth to the columns that have keys (`clampDepth`), and the
 * sub-branches of an off-row node are never generated at all, because no key could reach
 * one.
 *
 * **Typing steers a tree rather than killing it.** The characters typed past a tree's
 * own prefix are kept as `typed`, and every branch is matched against them: a branch
 * that still prefix-matches stays on screen and stays pressable, committing only the
 * part the user has not typed yet, and one that does not disappears (DESIGN.md §7).
 * A tree's prefix plus what has been typed into it is therefore the prefix it is
 * currently valid for, and that — not the prefix it was generated for — is what the
 * single comparison above is against.
 *
 * **Slots are positional.** Rank 0 of the alternatives always takes the upper row and
 * rank 1 always the lower one, so a key means a place and not a phrase. An unexpandable
 * branch leaves its slot empty rather than letting the next one slide up (DESIGN.md §10).
 *
 * **A tree outlives the buffer state that displaced it.** Because a tree is valid for one
 * exact prefix, a buffer that comes *back* to that prefix — by `⌥⌫`, by backspacing — can
 * have its graph back instead of paying for it twice, so superseded trees are kept against
 * the prefixes they were the graph for and `restore` looks one up. That is the §12 argument
 * run backwards, and it is what puts the graph back under the user's fingers on `⌥⌫` without
 * waiting for the model (DESIGN.md §11). *Prefixes* plural: a tree is kept against the one it
 * was grown for and, if typing had steered it, the one it was last on screen for — a hop
 * committed out of a filtered tree lands the undo on the second of those. Whether the restored
 * graph is also *finished*, and so whether the request is saved as well, is `complete`.
 */
import { config } from '../config.ts';
import type { PredictedToken } from '../prediction/types.ts';
import { cutPhrase, textOf, type Phrase } from './forks.ts';
import { clampDepth, codeForSlot, glyphForCode, slotForCode, slotKey } from './keymap.ts';
import type {
  Continuation,
  GraphNode,
  GraphSnapshot,
  Hop,
  NodeStatus,
  PendingExpansion,
  Slot,
  SlotRow,
} from './types.ts';

/** Alternative rank → row. Fixed, because a key's meaning is its slot (DESIGN.md §10). */
const SIBLING_ROWS: readonly SlotRow[] = ['upper', 'lower'];

const HOME_ROW: SlotRow = 'spine';

/**
 * How many superseded trees to keep against the prefixes they continue.
 *
 * Each is small — twelve branches and a window of tokens, with the tokens shared rather
 * than copied — and this only has to cover the states an undo can plausibly walk back
 * through. A miss costs a regeneration, never a wrong graph, so the bound is a memory
 * decision and nothing more.
 */
const MAX_CACHED_TREES = 32;

interface Branch {
  slot: Slot;
  status: NodeStatus;
  /**
   * Verbatim path text of every column before this one — the home-row phrases a press of
   * this key commits on the way to this node. Empty at depth 1.
   */
  base: string;
  /**
   * This column's own text: the readable phrase once it has one, and before that the raw
   * opening token the model branched on.
   */
  own: string;
  /**
   * True while `own` is still only that opening token — a subword fragment as often as
   * not, so it can be neither displayed nor committed, and it matches typed text only
   * loosely.
   */
  fragment: boolean;
  /**
   * What the model gave this branch's opening token at the fork it was cut from. 1 on a
   * home-row node, which is the greedy path and so certain by construction.
   *
   * Kept because it is what ranks one pending expansion against another inside a column
   * (DESIGN.md §9): a request spent on the likelier phrasing lights the likelier press.
   */
  probability: number;
  /**
   * The absolute prompt whose continuation this branch's phrase is: the buffer prefix,
   * the path before this column, and this column's opening token. Null on a home-row
   * node, which has no opening token and costs no request of its own.
   *
   * It is also an identity. Two branches with the same stem are continuations of the
   * same prompt, whatever tree they belong to, so an expansion that has already been
   * paid for can be carried into the tree that replaces it — see `Tree.inherited`.
   */
  stem: string | null;
  promoted: Continuation | null;
}

interface Tree {
  prefix: string;
  /**
   * Characters the user has typed past `prefix` since this tree was generated — the
   * consumed-prefix offset, shared by every branch because every branch continues the
   * same prefix (DESIGN.md §7). `prefix + typed` is what this tree is valid for now.
   * Always empty on the tree currently being generated, since a buffer change cancels
   * the run that was filling it.
   */
  typed: string;
  /**
   * The buffer's text after the caret, as of the last time `typed` was measured.
   *
   * Only what the user types is allowed into `typed`, and the caret prefix alone cannot
   * say whether it was typed: moving the caret right over text that was already there
   * extends the prefix exactly as typing does. The text after the caret is what
   * separates them — typing at the caret leaves it alone, and every other kind of edit
   * or caret move disturbs it.
   */
  tail: string;
  /**
   * The greedy path continuing `prefix`, as one run of tokens. Grows as the stream
   * arrives, and the home row is *sliced* out of it: column 1 is the first phrase cut
   * from it, column 2 the phrase cut from what is left, and so on. So every home-row
   * node past the first costs no request of its own — which is the same observation
   * re-rooting rests on (DESIGN.md §12), spent ahead of the commit rather than after it.
   */
  source: PredictedToken[];
  /** True once the scheduler has stopped extending the window. */
  spineSealed: boolean;
  /**
   * The column more tokens would buy, or null when the chain ended at a real stop and
   * further tokens would only extend material past the last column the grid can address.
   *
   * A depth rather than a flag, because the scheduler prices this against the expansions
   * it is competing with, and what it is competing for is a column (DESIGN.md §9): a
   * window that would finish column 2 outranks an alternative in column 3 and loses to one
   * in column 1. What `spineFrontier` reads.
   */
  frontier: number | null;
  /** Whether the spine came from a promoted tail rather than a fresh request. */
  reRooted: boolean;
  branches: Map<string, Branch>;
  /**
   * Expansions the tree this one replaced had already paid for, keyed by stem.
   *
   * A commit re-roots: the columns past the committed one were generated from prompts
   * that are still exactly valid, they have merely shifted one place left (DESIGN.md
   * §12). Their home-row phrases come back for free, because the promoted tokens re-cut
   * to the same columns — but their alternatives cost a request each, and at
   * `maxDepth: 4` throwing those away discards most of the request budget for a commit
   * that changed nothing about them.
   *
   * Stem equality is the whole test, and it is exact rather than heuristic: same
   * absolute prompt means same continuation, so the phrase is as valid in this tree as
   * it was in the last one and still lands bit-identically in the buffer. Which also
   * means this needs no notion of *why* the tree changed — a regeneration that happens
   * to reproduce a prompt keeps its expansion too. What the two trees need not agree on
   * is where they split that prompt, which is why this holds absolute text rather than
   * branches; see `Expansion` and `adopt`.
   */
  inherited: Map<string, Expansion>;
}

/**
 * An expansion some tree has already paid for, in the only terms that outlive the tree:
 * the absolute prompt it continues — the stem it is keyed by — and the absolute text it
 * puts in the buffer.
 *
 * Deliberately not a `Branch`. A branch splits that text into the path before its column
 * and the column's own phrase, and *where* it splits is a fact about the tree holding it,
 * not about the expansion: a keystroke moves the split one character right, and a commit
 * moves it a whole phrase left, while the stem stays the same string either way. Carrying
 * the old split into the new tree would leave `base + own` no longer reconstructing the
 * prompt, and the difference is text already at the caret — committed a second time, and
 * printed in the cell that promised it. So only the absolute text is kept, and the
 * adopting tree re-splits it at its own base.
 */
interface Expansion {
  /** `prefix + base + own` of the branch this came from: what a press would insert. */
  text: string;
  promoted: Continuation | null;
}

export class GraphStore {
  private tree: Tree | null = null;
  /**
   * The tree the live one is replacing, kept only for as long as it is the best thing
   * to render.
   *
   * A new tree starts with nothing in it, and painting that emptiness is exactly the
   * passive-autocomplete flicker the project exists to replace (DESIGN.md §7) — so the
   * previous tree is held here and goes on being rendered until the replacement has a
   * phrase to show. It is filtered alongside the live one, so while its surviving
   * branches still match what the user has typed they stay pressable rather than
   * merely visible; once they stop matching it is its own prefix that marks it stale.
   */
  private shown: Tree | null = null;
  /**
   * Trees that have been on screen, keyed by the buffer prefix each one continues.
   *
   * Insertion-ordered and bounded, so the oldest state falls out first. Written whenever a
   * tree leaves the screen, read by `restore` when the buffer returns to a prefix one of
   * them was grown for.
   */
  private readonly cache = new Map<string, Tree>();
  private listeners: Array<(snapshot: GraphSnapshot) => void> = [];

  subscribe(listener: (snapshot: GraphSnapshot) => void): void {
    this.listeners.push(listener);
    listener(this.snapshot());
  }

  /**
   * Start a tree for `prefix`.
   *
   * `seed` is a promoted tail from a commit: tokens the model already produced past
   * the committed phrase, which continue `prefix` bit-identically and so are still
   * exactly valid (DESIGN.md §12). Passing them means the home row paints with no
   * request at all — as many columns of it as they reach.
   *
   * The tree being replaced stays on screen until this one has a phrase — the graph
   * does not blink empty for the duration of a request — and hands over its expansions,
   * which any column of the new tree that continues the same prompt adopts. It is also
   * stashed against its own prefix, so a buffer that comes back to that prefix gets it
   * back whole rather than only its expansions (DESIGN.md §11).
   *
   * `tail` is the buffer's text after the caret, the baseline every later filter is
   * measured against.
   *
   * `typed` is the buffer's text past `prefix` — the fragment `healPrompt` cut off the end
   * so the model would be sent a prompt it can tokenize. The tree opens already steered
   * onto the real buffer rather than being marked stale for a keystroke, and everything
   * downstream reads it as what it is: characters that are in the buffer, in real text,
   * that no branch should offer to type again.
   */
  open(prefix: string, tail: string, seed?: Continuation | null, typed = ''): void {
    const outgoing = this.tree;
    if (outgoing) this.stash(outgoing);
    if (outgoing && hasVisibleNode(outgoing)) this.shown = outgoing;
    const usable = seed && seed.prompt === prefix ? seed.tokens : [];
    this.tree = {
      prefix,
      typed,
      tail,
      source: [...usable],
      spineSealed: false,
      frontier: null,
      reRooted: usable.length > 0,
      branches: new Map(),
      // Both the tree being replaced and the one still holding the screen, since those
      // differ whenever a regeneration is superseded before it had anything of its own.
      // Backspacing a keystroke lands back on prompts the held tree already paid for.
      inherited: expansionsOf(this.shown, outgoing),
    };
    this.recut();
  }

  /**
   * Steer what is on screen onto `bufferPrefix`, with no request and no round trip.
   *
   * This is the whole of DESIGN.md §7 on the store side. The characters typed past a
   * tree's own prefix are recorded, and from then on every branch is matched against
   * them: `delayed` survives the user typing `d` because it still prefix-matches, and
   * commits only `elayed…`; branches that no longer match vanish, leaving their slots
   * empty — never back-filled, because a key means a place (DESIGN.md §10).
   *
   * Anything that is not the user typing forward at the caret — a deletion, a caret
   * move, an edit behind the caret — cannot be filtered onto at all. The offset resets,
   * so the tree renders whole again and its own prefix marks it stale. That is also
   * what makes backspacing restore branches the previous keystroke filtered away.
   *
   * Which is why this takes the text after the caret as well as the text before it. A
   * caret walking right over text that is already in the buffer extends the prefix
   * character by character exactly as typing does, and reading it as typing would let
   * a branch be pressed for a remainder the user never typed — splicing the rest of the
   * phrase in front of the text that filtered it.
   */
  filter(bufferPrefix: string, bufferTail: string): void {
    consume(this.tree, bufferPrefix, bufferTail);
    consume(this.shown, bufferPrefix, bufferTail);
    // Re-cut, because typing does more than hide branches: it is evidence, and the fork
    // test reads it (`forks.ts`). A candidate the model ranked far below the offering floor
    // stops being a guess once the user has typed into it, so the slots are re-derived from
    // the same tokens rather than merely emptied. Nothing is requested — the window is
    // already here, and this only asks it a better question.
    if (this.tree) this.recut();
    else this.notify();
  }

  /**
   * Put the graph that accompanied `bufferPrefix` back on screen, with no request, and
   * report whether the tree now live is valid for it.
   *
   * This is the undo half of DESIGN.md §11, and it rests on the same observation §12 does,
   * pointed backwards. A tree was generated from one exact prompt and is valid for
   * precisely that prompt, so it does not stop being valid when the buffer moves on — only
   * when the buffer moves on *and stays there*. Coming back to that prefix makes the
   * stashed tree exactly right again, bit for bit, so undo can be instant and the graph
   * never blinks through a regeneration it does not need.
   *
   * Two ways to be already right, and both matter. There may be a stashed tree for this
   * prefix, which is the case after a commit or a landed regeneration. Or the *live* tree
   * may still be the one: undoing inside the debounce window means nothing was ever
   * requested to displace it, so there is nothing stashed and nothing to do but re-measure
   * it against the buffer it is back on.
   *
   * A true return says the graph is back and pressable, not that it is finished — a stashed
   * tree can be one that was steered onto this prefix by typing rather than grown for it,
   * and that one still owes the regeneration typing always has behind it. `complete` is the
   * question about requests; this is the question about the screen.
   *
   * A false return is not a failure, just a miss — the caller regenerates, which is what it
   * would have done anyway.
   */
  restore(bufferPrefix: string, bufferTail: string): boolean {
    const cached = this.cache.get(bufferPrefix);

    if (cached) {
      // The same rule `open` follows: a tree leaving the screen is kept. Undo does not only
      // move backwards — reversing a deletion moves the buffer forward — so the state being
      // displaced here is one that can be returned to as well.
      if (this.tree) this.stash(this.tree);
      // `typed` comes back with it: the copy was filed against this prefix, so whatever
      // split it holds between grown-for and typed-into is the split that makes it valid
      // here, and the remainders every branch commits are measured off it.
      this.tree = copyTree(cached, bufferTail, cached.typed);
      // The restored tree is whole and readable, so there is nothing for a held tree to
      // hold the screen against.
      this.shown = null;
    } else {
      consume(this.tree, bufferPrefix, bufferTail);
      consume(this.shown, bufferPrefix, bufferTail);
    }

    this.notify();
    // Only the live tree counts. A held one may well match, but nothing is generating into
    // it any more, so reporting it as restored would leave a half-filled graph on screen
    // with no request coming to finish it.
    return this.tree !== null && livePrefix(this.tree) === bufferPrefix;
  }

  /** Drop the tree entirely. Only for an empty buffer — otherwise the graph blinks. */
  clear(): void {
    this.tree = null;
    this.shown = null;
    this.notify();
  }

  /** The prefix the current tree continues, or null if there is no tree. */
  get prefix(): string | null {
    return this.tree?.prefix ?? null;
  }

  /**
   * The prompt that would extend the spine window: the tree's prefix plus everything
   * generated so far. Extending rather than re-requesting keeps the prompt prefix
   * append-only, so the KV cache survives and the hop stays in the warm band — and it is
   * one window for the whole home row, not one per column, so the columns past the first
   * are cut out of tokens that were going to be fetched anyway.
   */
  extensionPrompt(): string | null {
    if (!this.tree) return null;
    return this.tree.prefix + textOf(this.tree.source);
  }

  /**
   * The column another window request would buy, or null if none would.
   *
   * Either the column being cut is still growing, or there are columns left in the grid
   * and the window ran out before them. Null means the chain ended at a real stop — or
   * that the window has been sealed, after which no further tokens are coming whatever
   * the chain would have done with them.
   */
  spineFrontier(): number | null {
    if (!this.tree || this.tree.spineSealed) return null;
    return this.tree.frontier;
  }

  /**
   * Whether the tree is finished *for the buffer it is on*: grown for this exact prefix, no
   * more window to ask for, and every addressable slot resolved. False for an empty store.
   *
   * What a restored tree is measured against. A stashed tree is only worth as much as it
   * had when it left the screen, and one stashed mid-stream comes back with a column still
   * growing or a slot still `…` — nothing is generating into it any more, so the caller has
   * to put a regeneration behind it.
   *
   * A steered tree is the other way of not being finished, and it is easy to miss because
   * nothing about it is unresolved: it was grown for a shorter prefix and filtered onto this
   * one, so the branches that stopped matching left their slots empty, and what refills those
   * is the regeneration typing always has behind it (DESIGN.md §7). Restoring one puts the
   * graph the user was reading back instantly, but it does not buy the request off.
   */
  complete(): boolean {
    if (!this.tree || this.tree.typed !== '') return false;
    return this.spineFrontier() === null && this.pendingExpansions().length === 0;
  }

  /**
   * How many slots are pressable at this instant.
   *
   * What the tree is *worth* right now, which is the quantity progressive expansion exists
   * to grow: a hotkey goes live the moment its node reads as a phrase, so this climbs with
   * every request that lands rather than stepping from nothing to everything at the end
   * (DESIGN.md §9). The scheduler records it against each request, which is what turns the
   * §9 timeline from a sketch into a measurement.
   *
   * The same test `commit` makes, so it counts exactly the keys that would fire — a `ready`
   * branch the typing has filtered off screen is not one of them.
   */
  liveSlots(): number {
    const tree = this.visible();
    if (!tree) return 0;

    const depth = clampDepth(config.maxDepth);
    let live = 0;
    for (const branch of tree.branches.values()) {
      if (branch.slot.depth > depth || branch.status !== 'ready') continue;
      if (matchBranch(tree, branch)?.remainder) live++;
    }
    return live;
  }

  appendSpineToken(token: PredictedToken): void {
    if (!this.tree) return;
    this.tree.source.push(token);
    this.recut();
  }

  /**
   * No more spine tokens are coming. Whatever is cut now is what the user reads.
   *
   * Called the moment the window stops being worth a request rather than at the end of a
   * run, because sealing is what makes a column that ran out mid-phrase *readable*: it is
   * cut back to its last whole word and its home-row key goes live. Deferring it until the
   * off-row expansions had finished would leave the likeliest press in the grid pulsing
   * `…` while requests were spent on its alternatives.
   */
  sealSpine(): void {
    if (!this.tree || this.tree.spineSealed) return;
    this.tree.spineSealed = true;
    this.recut();
  }

  /**
   * Branches still waiting to be turned into readable phrases — the work the scheduler
   * has to rank, with the stem that identifies each one and the probability that prices
   * it (DESIGN.md §9).
   *
   * Listed shallowest first and, inside a column, most probable first, which is the order
   * they *would* be spent in with nothing else competing. It is not the whole ordering,
   * though: window extensions compete for the same serial slot and are interleaved with
   * these by the column each one serves, so the scheduler ranks the two together rather
   * than draining this list.
   *
   * Re-derived per request rather than snapshotted, because the set moves while a run is
   * in flight: extending the window plants columns that did not exist, and typing retires
   * branches that no longer match.
   */
  pendingExpansions(maxDepth = clampDepth(config.maxDepth)): PendingExpansion[] {
    if (!this.tree) return [];
    const pending: PendingExpansion[] = [];
    for (let depth = 1; depth <= maxDepth; depth++) {
      for (const row of SIBLING_ROWS) {
        const branch = this.tree.branches.get(slotKey({ depth, row }));
        if (branch?.status !== 'candidate' || branch.stem === null) continue;
        // Never spend a request on a branch the typing has already filtered off screen. It
        // could not be shown or pressed even if it landed, and every column past the one
        // the user has typed into is in that state — which at depth 4 is most of the grid,
        // and requests are a serial resource (DESIGN.md §9). The branch stays in the tree:
        // one backspace makes it reachable again, and then it is worth asking for.
        if (!matchBranch(this.tree, branch)) continue;
        pending.push({ slot: branch.slot, stem: branch.stem, probability: branch.probability });
      }
    }
    return pending;
  }

  markExpanding(slot: Slot): void {
    const branch = this.tree?.branches.get(slotKey(slot));
    if (!branch || branch.status !== 'candidate') return;
    branch.status = 'expanding';
    this.notify();
  }

  /**
   * An expansion landed: cut a phrase out of it and light the hotkey.
   *
   * The phrase is cut with the branch's opening token as preceding context, so a
   * fragment seed (`bec`) is carried on until the word closes (`because of`) — the
   * cut rules in `forks.ts` guarantee the result lands on a word boundary, which is
   * what keeps subword fragments off the screen.
   *
   * Reports whether the slot actually lit. A request can land in full and still buy
   * nothing — see below — and the scheduler's timeline is only worth reading if it says
   * so, since "twelve requests spent" and "twelve slots bought" are the two numbers the
   * §9 budget is the ratio of.
   */
  resolveExpansion(slot: Slot, continuation: Continuation): boolean {
    const tree = this.tree;
    const branch = tree?.branches.get(slotKey(slot));
    if (!tree || !branch) return false;
    // A phrase belongs to the prompt it was generated from, and a slot is not that
    // prompt: a re-cut can retire a branch and put a different one in the same slot
    // while its request is in flight. The stem is the identity, so compare it rather
    // than trusting the slot to have stayed still.
    if (branch.stem !== continuation.prompt) return false;

    // The node's own phrase is only this column's text — the path before it belongs to
    // the home-row nodes a press would commit on the way here, and spends none of this
    // node's word budget. What the shared lead and the opening token spend does come off
    // both ends of it.
    const spent = countWords(branch.own);
    const phrase = cutPhrase(continuation.tokens, {
      precedingText: branch.stem,
      minWords: Math.max(1, config.minPhraseWords - spent),
      maxWords: Math.max(1, config.maxPhraseWords - spent),
    });

    // An expansion that yielded no phrase leaves nothing but the opening token, which
    // is a subword fragment as often as not (`bec`). Lighting the hotkey on that would
    // put a fragment in the slot and commit one into the buffer, so the slot goes back
    // to `…` instead: a missed branch is invisible, a fragment label is a broken
    // instrument (DESIGN.md §3). Happens when the window closed — on EOS or a token
    // budget spent on a digit or URL run — without ever reaching a word boundary.
    if (phrase.text === '') {
      branch.status = 'candidate';
      this.notify();
      return false;
    }

    branch.own += phrase.text;
    branch.fragment = false;
    branch.status = 'ready';
    branch.promoted = promote(
      tree.prefix + branch.base + branch.own,
      continuation.tokens.slice(phrase.end),
    );
    this.notify();
    return true;
  }

  /**
   * Hand back every slot a cancelled run left mid-request.
   *
   * The same argument `copyTree` makes about a tree leaving the screen, and it applies just
   * as hard to one that stays: a request belongs to the run that issued it, so once that run
   * is superseded nothing will ever deliver into the slot it marked. Left `expanding`, the
   * slot pulses `…` at a hotkey that can never fire — and worse, it is no longer *pending*,
   * so the run that replaces this one skips it and the column is short a phrase for good.
   * The tree is untouched otherwise; the branch is simply owed a request again.
   *
   * This is the common case while typing, not an edge one: every keystroke inside a word
   * cancels a run that is usually mid-expansion, and the run behind it refines the very same
   * tree.
   */
  releaseExpanding(): void {
    let released = false;
    for (const tree of [this.tree, this.shown]) {
      for (const branch of tree?.branches.values() ?? []) {
        if (branch.status !== 'expanding') continue;
        branch.status = 'candidate';
        released = true;
      }
    }
    if (released) this.notify();
  }

  /** Give up on a branch: the slot stays visible and stays unpressable. */
  failExpansion(slot: Slot): void {
    const branch = this.tree?.branches.get(slotKey(slot));
    if (!branch) return;
    branch.status = 'candidate';
    this.notify();
  }

  /**
   * What pressing `code` commits — the whole path from the root to that node, in one
   * action — or null if it commits nothing. Nothing is the case for an empty slot, a
   * branch that is not a readable phrase yet, a branch the typed text has filtered away,
   * a column the grid cannot address, and any node belonging to a superseded tree. A
   * keypress must only ever insert text the user could read in that slot.
   *
   * Resolved against the tree that is *on screen* rather than the one being generated,
   * which is what lets a filtered branch stay pressable with no round trip. That is
   * not a loosening: a tree only renders as live when `prefix + typed` is the buffer,
   * so the text it inserts still lands bit-identically on the continuation the model
   * produced. The comparison below is the same one the renderer makes, so pressable
   * and readable remain the same set.
   */
  commit(code: string, prefix: string): Hop | null {
    const tree = this.visible();
    if (!tree || livePrefix(tree) !== prefix) return null;

    const slot = slotForCode(code);
    if (!slot || slot.depth > clampDepth(config.maxDepth)) return null;

    const branch = tree.branches.get(slotKey(slot));
    if (!branch || branch.status !== 'ready') return null;

    const match = matchBranch(tree, branch);
    if (!match || match.remainder === '') return null;

    return { text: match.remainder, promoted: match.verbatim ? branch.promoted : null };
  }

  snapshot(): GraphSnapshot {
    const depth = clampDepth(config.maxDepth);
    const tree = this.visible();
    if (!tree) {
      return { prefix: '', depth, nodes: [], ghost: '', empty: true };
    }

    const prefix = livePrefix(tree);
    const nodes: GraphNode[] = [];
    for (const branch of tree.branches.values()) {
      if (branch.slot.depth > depth) continue;
      const node = toNode(tree, branch, prefix);
      if (node) nodes.push(node);
    }

    const spine = tree.branches.get(slotKey({ depth: 1, row: HOME_ROW }));
    return {
      prefix,
      depth,
      nodes,
      // The ghost is the *first* home-row phrase, so what `⌥h` commits is legible inline
      // before the graph has even been read. Not the whole home row: the ghost sits in
      // the buffer's own text, and four columns of it spliced at the caret would read as
      // a paragraph the user had already written. Filtered down to the remainder like any
      // other node — the typed characters are already at the caret, in real text.
      ghost: spine ? (matchBranch(tree, spine)?.remainder ?? '') : '',
      empty: !nodes.some((node) => node.text !== ''),
    };
  }

  /** True if this tree was promoted from a commit rather than requested. */
  get reRooted(): boolean {
    return this.tree?.reRooted ?? false;
  }

  /**
   * Which tree renders: the live one as soon as it has something readable, and the one
   * it replaced until then.
   *
   * Emptiness is what decides it, and arriving is not the same as having something to
   * show. A tree that sealed on a stream that returned no phrase, and a tree the typing
   * has filtered down to nothing, are both an empty graph — and neither is a reason to
   * take a readable one off the screen while the user is mid-keystroke, since the tree
   * being held has been filtered by the same typed characters and whatever survived in
   * it still continues the buffer. The graph clears only when both are empty.
   *
   * Rendering and `commit` both read this, and that is the point: one tree is on
   * screen, so exactly one tree can be pressed. Whether it may be pressed is still the
   * prefix comparison — a held tree the user has typed away from reports the prefix it
   * matches, not the buffer's, and is refused for it.
   */
  private visible(): Tree | null {
    const tree = this.tree;
    if (!tree) return null;
    if (hasVisibleNode(tree)) return tree;
    // Only worth holding while it still has something to hold the screen *with*. A
    // held tree the typing has emptied is not better than the empty one replacing it,
    // and preferring it would report a prefix the buffer has moved past for a graph
    // with nothing in it either way.
    return this.shown && hasVisibleNode(this.shown) ? this.shown : tree;
  }

  /**
   * Keep a tree that is leaving the screen, against every buffer prefix it was the graph
   * for — which is two of them, not one.
   *
   * Its own prefix is the state it was *generated* for, and undoing all the way back there
   * wants it whole. But `prefix + typed` is the state it was last actually *on screen* for,
   * and that is where an undo lands whenever the hop being taken back was committed out of
   * a filtered tree — type `f`, press `⌥h` inside the debounce window, and the buffer comes
   * back to a prefix no tree was ever generated for. Keeping only the unfiltered copy makes
   * the graph the user was reading the one state that cannot be given back: it survives on
   * screen for as long as `shown` happens to still hold it, and goes stale and unpressable
   * for a round trip the moment anything has displaced it.
   *
   * The prefix is the whole of the identity check either way, and it is exact rather than
   * approximate: a hit is a tree that continues precisely this prompt — steered onto it by
   * characters that are in the buffer as real text — so the text it commits still lands
   * bit-identically (DESIGN.md §12). That is why this needs no notion of *why* the buffer
   * moved: an undo, a backspace and a retyped word all come back to the same key.
   *
   * Copies, because branches are mutated in place as expansions land and as typing filters
   * them, and the original goes on living as `shown`. The tokens inside are immutable, so
   * they are shared rather than cloned.
   */
  private stash(tree: Tree): void {
    this.keep(tree.prefix, copyTree(tree, tree.tail, ''));
    if (tree.typed !== '') this.keep(livePrefix(tree), copyTree(tree, tree.tail, tree.typed));
  }

  /** File one copy under one prefix, newest last, and evict down to the bound. */
  private keep(prefix: string, copy: Tree): void {
    if (!hasVisibleNode(copy)) return;
    // A tree generated for this prefix beats one steered onto it — same graph, minus the
    // slots the typing emptied — so a steered copy never displaces an exact one.
    if (copy.typed !== '' && this.cache.get(prefix)?.typed === '') return;

    // Re-inserting moves it to the back of the eviction order, which is what makes a state
    // the user keeps returning to the last one to be dropped.
    this.cache.delete(prefix);
    this.cache.set(prefix, copy);

    for (const key of this.cache.keys()) {
      if (this.cache.size <= MAX_CACHED_TREES) break;
      this.cache.delete(key);
    }
  }

  /**
   * Re-derive every column from the tokens held so far. Cheap enough to run per streamed
   * token, which is what lets the home row paint as it arrives.
   *
   * One pass, left to right: cut a phrase, plant the column, then cut the next phrase out
   * of what is left. A settled cut cannot move when more tokens arrive — the scan stops
   * at the first stop it finds, and appending never changes an earlier position — so a
   * column that exists is immutable, and the chain can only ever grow rightward.
   */
  private recut(): void {
    const tree = this.tree;
    if (!tree) return;

    const depth = clampDepth(config.maxDepth);
    /** Token index this column's phrase starts at. */
    let start = 0;
    /** Path text of the columns before this one. */
    let base = '';
    let planted = 0;
    tree.frontier = null;

    // A re-cut can retire a branch — typing narrows which alternatives are worth a slot —
    // and one backspace brings it straight back. Fold what this tree has already paid for
    // into its own inherited map first, so a returning branch is adopted at its stem rather
    // than re-requested. Same argument as `open`'s, applied to a tree replacing itself.
    for (const [stem, expansion] of expansionsOf(tree)) tree.inherited.set(stem, expansion);

    while (planted < depth) {
      const tokens = tree.source.slice(start);
      const phrase = cutPhrase(tokens, {
        precedingText: tree.prefix + base,
        // Typed characters are measured from the tree's prefix, so what this run has had
        // typed into it is whatever is left once the columns before it are accounted for.
        // Empty when the typing has not reached this column — or has already diverged from
        // it, which makes the column unreachable and the question moot.
        typed: tree.typed.startsWith(base) ? tree.typed.slice(base.length) : '',
      });
      const settled = phrase.settled || tree.spineSealed;

      // Nothing readable in the window yet — not even one whole word. The column stays
      // absent rather than showing a fragment, which at depth 1 is the graph holding the
      // previous tree on screen and deeper is a slot waiting to fill.
      if (phrase.text === '') {
        // More tokens would buy the column that isn't there — the next one along.
        if (!phrase.settled) tree.frontier = planted + 1;
        break;
      }

      planted++;
      const slot: Slot = { depth: planted, row: HOME_ROW };
      setBranch(tree, {
        slot,
        // The home row is the greedy path, so it has no opening token to expand — a
        // column of it is readable the moment its phrase stops growing.
        status: settled ? 'ready' : 'candidate',
        base,
        own: phrase.text,
        fragment: false,
        probability: 1,
        stem: null,
        promoted: promote(tree.prefix + base + phrase.text, tokens.slice(phrase.end)),
      });
      setAlternatives(tree, planted, base, tokens, phrase);

      // This column is still growing, so where the next one starts isn't known yet — and
      // more tokens would buy *this* column rather than the next, which is what makes the
      // frontier a depth: it is the column the window is currently paying for.
      if (!settled) {
        tree.frontier = planted;
        break;
      }
      // The model started a new paragraph. A phrase never crosses a line break, and
      // neither does a path: one keypress that jumps into the next paragraph is not one
      // continuation of this one.
      if (phrase.reason === 'break') break;

      base += phrase.text;
      start += phrase.end;
    }

    for (const [key, branch] of tree.branches) {
      if (branch.slot.depth > planted) tree.branches.delete(key);
    }

    this.notify();
  }

  private notify(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }
}

/**
 * Plant this column's off-row nodes: the runners-up at the point inside its phrase where
 * the model was first undecided, which are alternative phrasings of *this* hop and share
 * everything before that point with the home-row node above or below them.
 */
function setAlternatives(
  tree: Tree,
  depth: number,
  base: string,
  tokens: PredictedToken[],
  phrase: Phrase,
): void {
  const alternatives = phrase.fork?.alternatives ?? [];
  const lead = phrase.fork ? textOf(tokens, 0, phrase.fork.index) : '';

  SIBLING_ROWS.forEach((row, rank) => {
    const slot: Slot = { depth, row };
    const key = slotKey(slot);
    const alternative = alternatives[rank];

    if (!alternative) {
      tree.branches.delete(key);
      return;
    }

    const stem = tree.prefix + base + lead + alternative.token;
    // Rebuilding a branch that is already expanding or ready would throw away the
    // request that got it there. The stem is the branch's identity, and a branch point
    // cannot move once found — forks are discovered in stream order — so an unchanged
    // stem means an unchanged branch.
    if (tree.branches.get(key)?.stem === stem) return;

    // Whatever tree paid for this prompt, the phrase it bought is a continuation of it,
    // so it is as valid here as it was there. Re-rooting is where this pays: the columns
    // past a commit shift left with their expansions intact.
    tree.branches.set(
      key,
      adopt(tree, slot, base, stem, alternative.probability) ?? {
        slot,
        status: 'candidate',
        base,
        own: lead + alternative.token,
        fragment: true,
        probability: alternative.probability,
        stem,
        promoted: null,
      },
    );
  });
}

/**
 * Take over an expansion already paid for at this stem, re-split at this tree's own base,
 * or null if nothing has continued this prompt.
 *
 * The re-split is the whole of it, and it is exact rather than a best effort. Both trees
 * built the same stem as *their* absolute base followed by the branch's opening token, so
 * this tree's base is a prefix of the stem, which is a prefix of the text the expansion
 * puts in the buffer. Cutting that text at this base therefore yields precisely the part
 * this column still owes — whether the base grew because the user typed into the phrase,
 * or shrank because a commit moved the tree's prefix past it.
 */
function adopt(
  tree: Tree,
  slot: Slot,
  base: string,
  stem: string,
  probability: number,
): Branch | null {
  const inherited = tree.inherited.get(stem);
  const absoluteBase = tree.prefix + base;
  // Belt and braces: the invariant above makes this hold by construction, and if it ever
  // stops holding the slot is worth a fresh request rather than a mis-split commit.
  if (!inherited?.text.startsWith(absoluteBase)) return null;

  return {
    slot,
    status: 'ready',
    base,
    own: inherited.text.slice(absoluteBase.length),
    fragment: false,
    // This tree's own reading of the fork, not the one the expansion was bought under: the
    // adopted phrase is the same text either way, but what it is worth *here* is a fact
    // about this tree's distribution. It only ranks pending work, and an adopted branch is
    // already `ready`, so this is the harmless half of the re-split.
    probability,
    stem,
    // Absolute already — a promoted tail names the prompt it continues, and that prompt
    // is a fact about the model's output rather than about either tree.
    promoted: inherited.promoted,
  };
}

/**
 * A tree detached from the one it was copied from — safe to put away, and safe to bring
 * back into a live store.
 *
 * `typed` is the caller's rather than the tree's, because a copy is filed against a prefix
 * and `typed` is the difference between that prefix and the one the tree was grown for: `''`
 * for a copy kept against its own prefix, and the characters typed into it for one kept
 * against the buffer it was last steered onto. `tail` is the caller's for the same kind of
 * reason — the baseline for measuring the next keystroke is a fact about the buffer now, not
 * about the tree.
 *
 * A branch caught mid-request goes back to `candidate`. Its request belonged to the run
 * that was cancelled when this tree left the screen, and nothing will ever deliver into a
 * copy — so `expanding` here would be a slot pulsing `…` at a hotkey that can never fire.
 * As a candidate it is simply owed a request again.
 */
function copyTree(tree: Tree, tail: string, typed: string): Tree {
  const branches = new Map<string, Branch>();
  for (const [key, branch] of tree.branches) {
    branches.set(key, {
      ...branch,
      status: branch.status === 'expanding' ? 'candidate' : branch.status,
    });
  }

  return {
    ...tree,
    typed,
    tail,
    source: [...tree.source],
    branches,
    inherited: new Map(tree.inherited),
  };
}

/**
 * Every expansion these trees have paid for, keyed by the prompt that bought it. Later
 * trees win, though a collision means two identical prompts and so identical phrases.
 */
function expansionsOf(...trees: Array<Tree | null>): Map<string, Expansion> {
  const expansions = new Map<string, Expansion>();
  for (const tree of trees) {
    if (!tree) continue;
    for (const branch of tree.branches.values()) {
      if (branch.stem === null || branch.status !== 'ready') continue;
      expansions.set(branch.stem, {
        text: tree.prefix + branch.base + branch.own,
        promoted: branch.promoted,
      });
    }
  }
  return expansions;
}

/** The buffer prefix a tree currently continues: what it was grown for, plus typing. */
function livePrefix(tree: Tree): string {
  return tree.prefix + tree.typed;
}

/**
 * Record how much of `bufferPrefix` this tree has had typed into it.
 *
 * Two conditions, and both are needed. The buffer must extend the tree's own prefix —
 * anything else is not a continuation of it at all. And the text after the caret must
 * be the same text as when the offset was last measured, because that is the only thing
 * that distinguishes characters the user typed from characters the caret merely moved
 * across. Failing either, the offset resets and the tree renders whole again rather than
 * showing remainders of a match that no longer holds.
 *
 * The baseline moves either way: `typed` always means "typed since the caret last
 * moved", so a tree steered onto a new caret position starts counting again from there.
 */
function consume(tree: Tree | null, bufferPrefix: string, bufferTail: string): void {
  if (!tree) return;
  const typedForward = bufferTail === tree.tail && bufferPrefix.startsWith(tree.prefix);
  tree.typed = typedForward ? bufferPrefix.slice(tree.prefix.length) : '';
  tree.tail = bufferTail;
}

/** What a branch still offers once the typed prefix is taken off its front. */
interface Match {
  /** Characters of this branch's own text the user has already typed. */
  consumed: string;
  /** What pressing it would insert now. Empty while the branch has no phrase yet. */
  remainder: string;
  /** Whether that remainder still joins the buffer as verbatim model output. */
  verbatim: boolean;
}

/**
 * Match a branch against what the user has typed, or null if it no longer matches.
 *
 * The text being matched is the whole path — a press commits every column to the left of
 * this node as well, so those are the characters the typing has to agree with, and the
 * remainder is what is left of the path rather than of the node.
 *
 * Two cases, because a branch is not always fully known. A branch with its phrase is
 * matched one-sidedly — the path must start with what has been typed — and what is left
 * over is what it commits. One that is still only an opening token is matched two-sidedly:
 * it survives while the typed text and what is known of it are consistent with each other,
 * in either direction, since typing past the opening says nothing about the phrase that
 * has not been generated yet. It cannot be pressed either way, so a wrong guess there
 * costs a `…` on screen and never a wrong commit.
 *
 * The comparison is against the text the branch would actually *insert* — `joinSeam`
 * applied — not its raw tokens, so a branch whose leading space was dropped against a
 * buffer that already ended in one still matches the letter the user typed next.
 */
function matchBranch(tree: Tree, branch: Branch): Match | null {
  const seam = joinSeam(tree.prefix, branch.base + branch.own);
  const typed = tree.typed;

  if (branch.fragment) {
    const consistent = seam.text.startsWith(typed) || typed.startsWith(seam.text);
    return consistent ? { consumed: typed, remainder: '', verbatim: true } : null;
  }

  if (!seam.text.startsWith(typed)) return null;
  const remainder = seam.text.slice(typed.length);
  // Typed out in full: there is nothing left for the key to insert, so the slot goes
  // empty and the regeneration behind it is what refills the column.
  return remainder === '' ? null : { consumed: typed, remainder, verbatim: seam.verbatim };
}

/** Whether this tree has anything readable on screen — after filtering. */
function hasVisibleNode(tree: Tree): boolean {
  for (const branch of tree.branches.values()) {
    if (matchBranch(tree, branch)?.remainder) return true;
  }
  return false;
}

function setBranch(tree: Tree, branch: Branch): void {
  tree.branches.set(slotKey(branch.slot), branch);
}

function toNode(tree: Tree, branch: Branch, prefix: string): GraphNode | null {
  const code = codeForSlot(branch.slot);
  if (!code) return null;

  // A branch filtered away leaves its slot empty rather than being replaced by the
  // next one along — the slot is a place, not a queue position (DESIGN.md §10).
  const match = matchBranch(tree, branch);
  if (!match) return null;

  // A node shows its own phrase, not the path it commits. The path is on screen already —
  // it is the home-row cells to the left of this one, which is what the grid geometry is
  // for and what reading before pressing means (DESIGN.md §8, §10). Repeating it in every
  // cell would print the first column's words four times over.
  //
  // Unless the typing has eaten all the way into this column, in which case this node's
  // own phrase *is* the whole of what it still inserts, and the part of it already at the
  // caret comes off the front like anywhere else.
  const atCaret = match.remainder.length <= branch.own.length;
  const shown = atCaret ? match.remainder : branch.own;

  // A branch that finishes a word the user was part-way through typing reads as a
  // fragment on its own, so the typed part is carried into the label. Display only —
  // `text` stays verbatim. `prefix` here already includes the typed characters, so
  // this is also what shows the consumed prefix of a filtered branch. Only a label that
  // lands at the caret can be continuing a word there; a deeper one continues the column
  // to its left instead, and that column's cell is the one showing the word.
  const continuesWord = atCaret && shown !== '' && !/^\s/.test(shown) && /\S$/.test(prefix);
  const carried = continuesWord ? (/(\S+)$/.exec(prefix)?.[1] ?? '') : '';

  return {
    slot: branch.slot,
    status: branch.status,
    text: match.remainder,
    label: shown.replace(/^\s+/, ''),
    carried,
    consumed: match.consumed,
    code,
    glyph: glyphForCode(code),
  };
}

/**
 * A tail worth re-rooting onto, or null.
 *
 * A tail that *opens* on a line break is worth nothing, and worse than nothing: a phrase
 * never crosses a break, so the tree it seeds cuts an empty phrase at token 0 and settles
 * there — no column, and `windowShort` false, so nothing ever asks for more. The graph
 * would go blank and stay blank while the status line reported a free re-root. It cannot
 * be salvaged by dropping the break either, since the tokens past it continue a prompt
 * with the break in it, not the buffer. So it is refused, and the commit pays for a
 * window from the new prefix like any other.
 *
 * Not an edge case: a column cut at a break ends *at* the break token, so the tail past
 * it begins there by construction (DESIGN.md §12).
 */
function promote(prompt: string, tokens: PredictedToken[]): Continuation | null {
  if (tokens.length < config.minPromotedTokens) return null;
  if (tokens[0]?.token.includes('\n')) return null;
  return { prompt, tokens };
}

/**
 * Committed text is the model's own bytes, verbatim: normalising it would put the
 * buffer out of step with the prompt the model saw, and that identity is what makes
 * the KV cache and re-rooting valid (DESIGN.md §12). Leading-space tokens therefore
 * need no handling at all — concatenation already gets the spacing right.
 *
 * The one case that needs a decision is a doubled space, where the buffer already
 * ended in whitespace and the continuation opened with more. That is visible in the
 * text, so readability wins — and the caller is told the join was no longer verbatim,
 * so the promoted tail gets dropped instead of being trusted against a buffer it no
 * longer matches.
 */
function joinSeam(prefix: string, text: string): { text: string; verbatim: boolean } {
  if (/\s$/.test(prefix) && /^\s/.test(text)) {
    return { text: text.replace(/^\s+/, ''), verbatim: false };
  }
  return { text, verbatim: true };
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed === '' ? 0 : trimmed.split(/\s+/).length;
}
