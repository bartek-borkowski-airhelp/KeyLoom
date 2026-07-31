/**
 * The tree: which node sits in which slot, what each one would commit, and how far
 * along each one is. Single source of truth for everything the graph renders and for
 * everything a hotkey is allowed to do.
 *
 * It holds no HTTP and starts no requests — `ExpansionScheduler` feeds it. Input
 * mutates it, generation results mutate it, and it renders; nothing reads the model
 * directly.
 *
 * Two things here carry the instrument:
 *
 * **A tree belongs to a prefix.** Every node describes a continuation of one exact
 * buffer prefix, so `prefix` is stored alongside them and every lookup is checked
 * against the buffer's current prefix. That is what makes "a hotkey never binds to a
 * stale node" a single comparison rather than a discipline.
 *
 * **Typing steers a tree rather than killing it.** The characters typed past a tree's
 * own prefix are kept as `typed`, and every branch is matched against them: a branch
 * that still prefix-matches stays on screen and stays pressable, committing only the
 * part the user has not typed yet, and one that does not disappears (DESIGN.md §7).
 * A tree's prefix plus what has been typed into it is therefore the prefix it is
 * currently valid for, and that — not the prefix it was generated for — is what the
 * single comparison above is against.
 *
 * **Slots are positional.** Rank 0 of the runners-up always takes the upper row and
 * rank 1 always the lower one, so a key means a place and not a phrase. An
 * unexpandable branch leaves its slot empty rather than letting the next one slide up
 * (DESIGN.md §10).
 */
import { config } from '../config.ts';
import type { PredictedToken } from '../prediction/types.ts';
import { cutPhrase, textOf } from './forks.ts';
import { codeForSlot, glyphForCode, slotForCode, slotKey } from './keymap.ts';
import type {
  Continuation,
  GraphNode,
  GraphSnapshot,
  Hop,
  NodeStatus,
  Slot,
  SlotRow,
} from './types.ts';

const SPINE: Slot = { depth: 1, row: 'spine' };

/** Runner-up rank → row. Fixed, because a key's meaning is its slot (DESIGN.md §10). */
const SIBLING_ROWS: readonly SlotRow[] = ['upper', 'lower'];

interface Branch {
  slot: Slot;
  status: NodeStatus;
  /**
   * The raw token that opens this branch — a subword fragment as often as not, and
   * never displayed. It is the branch's identity while unexpanded, and the tail of
   * the prompt that turns it into a phrase.
   */
  seed: string;
  text: string;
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
  /** The greedy path continuing `prefix`. Grows as the stream arrives. */
  source: PredictedToken[];
  /** True once the scheduler has stopped extending the window. */
  spineSealed: boolean;
  /** Text before the branch point — confident, and shared by every branch. */
  lead: string;
  /** Whether the spine came from a promoted tail rather than a fresh request. */
  reRooted: boolean;
  branches: Map<string, Branch>;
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
   * exactly valid (DESIGN.md §12). Passing them means the spine paints with no
   * request at all.
   *
   * The tree being replaced stays on screen until this one has a phrase — the graph
   * does not blink empty for the duration of a request.
   *
   * `tail` is the buffer's text after the caret, the baseline every later filter is
   * measured against.
   */
  open(prefix: string, tail: string, seed?: Continuation | null): void {
    if (this.tree && hasVisibleNode(this.tree)) this.shown = this.tree;
    const usable = seed && seed.prompt === prefix ? seed.tokens : [];
    this.tree = {
      prefix,
      typed: '',
      tail,
      source: [...usable],
      spineSealed: false,
      lead: '',
      reRooted: usable.length > 0,
      branches: new Map(),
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
    this.notify();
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
   * append-only, so the KV cache survives and the hop stays in the warm band.
   */
  extensionPrompt(): string | null {
    if (!this.tree) return null;
    return this.tree.prefix + textOf(this.tree.source);
  }

  /**
   * Whether the spine phrase still depends on tokens that haven't arrived. False
   * means the phrase is cut at a real stop and more tokens would only extend the
   * material past it.
   */
  needsMoreSpine(): boolean {
    if (!this.tree || this.tree.spineSealed) return false;
    return !cutPhrase(this.tree.source, { precedingText: this.tree.prefix }).settled;
  }

  appendSpineToken(token: PredictedToken): void {
    if (!this.tree) return;
    this.tree.source.push(token);
    this.recut();
  }

  /** No more spine tokens are coming. Whatever is cut now is what the user reads. */
  sealSpine(): void {
    if (!this.tree) return;
    this.tree.spineSealed = true;
    this.recut();
  }

  /**
   * Branches still waiting to be turned into readable phrases, in the order they
   * should be spent requests on: most probable runner-up first, shallowest first.
   */
  pendingExpansions(maxDepth = config.maxDepth): Slot[] {
    if (!this.tree) return [];
    const pending: Slot[] = [];
    for (let depth = 1; depth <= maxDepth; depth++) {
      for (const row of SIBLING_ROWS) {
        const branch = this.tree.branches.get(slotKey({ depth, row }));
        if (branch?.status === 'candidate') pending.push(branch.slot);
      }
    }
    return pending;
  }

  /**
   * The prompt that turns a candidate token into a readable phrase: the buffer, the
   * text every branch shares, then the branch's own opening token. This is also
   * exactly the text the node will commit up to that point, which is what lets the
   * expansion's leftover tokens be promoted on commit.
   */
  expansionPrompt(slot: Slot): string | null {
    const tree = this.tree;
    const branch = tree?.branches.get(slotKey(slot));
    if (!tree || !branch) return null;
    return tree.prefix + tree.lead + branch.seed;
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
   */
  resolveExpansion(slot: Slot, continuation: Continuation): void {
    const tree = this.tree;
    const branch = tree?.branches.get(slotKey(slot));
    if (!tree || !branch) return;

    const opening = tree.lead + branch.seed;
    // The node is one phrase, and the shared lead plus the opening token are already
    // part of it, so what they spend comes off both ends of the word budget.
    const spent = countWords(opening);
    const phrase = cutPhrase(continuation.tokens, {
      precedingText: tree.prefix + opening,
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
      return;
    }

    branch.text = opening + phrase.text;
    branch.status = 'ready';
    branch.promoted = promote(
      tree.prefix + branch.text,
      continuation.tokens.slice(phrase.end),
    );
    this.notify();
  }

  /** Give up on a branch: the slot stays visible and stays unpressable. */
  failExpansion(slot: Slot): void {
    const branch = this.tree?.branches.get(slotKey(slot));
    if (!branch) return;
    branch.status = 'candidate';
    this.notify();
  }

  /**
   * What pressing `code` commits, or null if it commits nothing — which is the case
   * for an empty slot, a branch that is not a readable phrase yet, a branch the typed
   * text has filtered away, and any node belonging to a superseded tree. A keypress
   * must only ever insert text the user could read in that slot.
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
    if (!slot || slot.depth > config.maxDepth) return null;

    const branch = tree.branches.get(slotKey(slot));
    if (!branch || branch.status !== 'ready') return null;

    const match = matchBranch(tree, branch);
    if (!match || match.remainder === '') return null;

    return { text: match.remainder, promoted: match.verbatim ? branch.promoted : null };
  }

  snapshot(): GraphSnapshot {
    const tree = this.visible();
    if (!tree) {
      return { prefix: '', depth: config.maxDepth, nodes: [], ghost: '', empty: true };
    }

    const prefix = livePrefix(tree);
    const nodes: GraphNode[] = [];
    for (const branch of tree.branches.values()) {
      if (branch.slot.depth > config.maxDepth) continue;
      const node = toNode(tree, branch, prefix);
      if (node) nodes.push(node);
    }

    const spine = tree.branches.get(slotKey(SPINE));
    return {
      prefix,
      depth: config.maxDepth,
      nodes,
      // The ghost is the home-row phrase, so what `⌥h` commits is legible inline
      // before the graph has even been read. Filtered down to the remainder like any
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
   * Re-derive every branch from the tokens held so far. Cheap enough to run per
   * streamed token, which is what lets the spine paint as it arrives.
   */
  private recut(): void {
    const tree = this.tree;
    if (!tree) return;

    const phrase = cutPhrase(tree.source, { precedingText: tree.prefix });
    const readable = tree.spineSealed || phrase.settled;

    setBranch(tree, {
      slot: SPINE,
      // The spine is the greedy path, so it has no opening token to expand — it is
      // readable the moment its phrase stops growing.
      status: readable && phrase.text !== '' ? 'ready' : 'candidate',
      seed: '',
      text: phrase.text,
      promoted: promote(tree.prefix + phrase.text, tree.source.slice(phrase.end)),
    });

    tree.lead = phrase.fork ? textOf(tree.source, 0, phrase.fork.index) : '';

    const alternatives = phrase.fork?.alternatives ?? [];
    SIBLING_ROWS.forEach((row, rank) => {
      const slot: Slot = { depth: 1, row };
      const key = slotKey(slot);
      const alternative = alternatives[rank];

      if (!alternative) {
        tree.branches.delete(key);
        return;
      }
      // Rebuilding a branch that is already expanding or ready would throw away the
      // request that got it there. The branch point cannot move once found — forks
      // are discovered in stream order — so an unchanged seed means unchanged branch.
      if (tree.branches.get(key)?.seed === alternative.token) return;

      setBranch(tree, {
        slot,
        status: 'candidate',
        seed: alternative.token,
        text: '',
        promoted: null,
      });
    });

    this.notify();
  }

  private notify(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }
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
 * Two cases, because a branch is not always fully known. A `ready` branch has its whole
 * phrase, so the test is one-sided — the phrase must start with what has been typed —
 * and what is left over is what it commits. An unexpanded branch has only its opening
 * token, so the test is two-sided: it survives while the typed text and the opening are
 * still consistent with each other, in either direction, since typing past the opening
 * says nothing about the phrase that has not been generated yet. It cannot be pressed
 * either way, so a wrong guess there costs a `…` on screen and never a wrong commit.
 *
 * The comparison is against the text the branch would actually *insert* — `joinSeam`
 * applied — not its raw tokens, so a branch whose leading space was dropped against a
 * buffer that already ended in one still matches the letter the user typed next.
 */
function matchBranch(tree: Tree, branch: Branch): Match | null {
  const known = branch.text !== '' ? branch.text : tree.lead + branch.seed;
  const seam = joinSeam(tree.prefix, known);
  const typed = tree.typed;

  if (branch.text === '') {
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

  // A branch that finishes a word the user was part-way through typing reads as a
  // fragment on its own, so the typed part is carried into the label. Display only —
  // `text` stays verbatim. `prefix` here already includes the typed characters, so
  // this is also what shows the consumed prefix of a filtered branch.
  const continuesWord =
    match.remainder !== '' && !/^\s/.test(match.remainder) && /\S$/.test(prefix);
  const carried = continuesWord ? (/(\S+)$/.exec(prefix)?.[1] ?? '') : '';

  return {
    slot: branch.slot,
    status: branch.status,
    text: match.remainder,
    label: match.remainder.replace(/^\s+/, ''),
    carried,
    consumed: match.consumed,
    code,
    glyph: glyphForCode(code),
  };
}

function promote(prompt: string, tokens: PredictedToken[]): Continuation | null {
  return tokens.length >= config.minPromotedTokens ? { prompt, tokens } : null;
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
