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
   * previous tree is held here and goes on being rendered, marked stale by its own
   * prefix and with its hotkeys refused, until the replacement has a phrase to show.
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
   */
  open(prefix: string, seed?: Continuation | null): void {
    if (this.tree && hasPhrase(this.tree)) this.shown = this.tree;
    const usable = seed && seed.prompt === prefix ? seed.tokens : [];
    this.tree = {
      prefix,
      source: [...usable],
      spineSealed: false,
      lead: '',
      reRooted: usable.length > 0,
      branches: new Map(),
    };
    this.recut();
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
   * for an empty slot, a branch that is not a readable phrase yet, and any node
   * belonging to a superseded tree. A keypress must only ever insert text the user
   * could read in that slot.
   */
  commit(code: string, prefix: string): Hop | null {
    const tree = this.tree;
    if (!tree || tree.prefix !== prefix) return null;

    const slot = slotForCode(code);
    if (!slot || slot.depth > config.maxDepth) return null;

    const branch = tree.branches.get(slotKey(slot));
    if (!branch || branch.status !== 'ready' || branch.text === '') return null;

    const seam = joinSeam(prefix, branch.text);
    return { text: seam.text, promoted: seam.verbatim ? branch.promoted : null };
  }

  snapshot(): GraphSnapshot {
    const tree = this.visible();
    if (!tree) {
      return { prefix: '', depth: config.maxDepth, nodes: [], ghost: '', empty: true };
    }

    const nodes: GraphNode[] = [];
    for (const branch of tree.branches.values()) {
      if (branch.slot.depth > config.maxDepth) continue;
      const node = toNode(branch, tree.prefix);
      if (node) nodes.push(node);
    }

    const spine = tree.branches.get(slotKey(SPINE));
    return {
      prefix: tree.prefix,
      depth: config.maxDepth,
      nodes,
      // The ghost is the home-row phrase, so what `⌥h` commits is legible inline
      // before the graph has even been read.
      ghost: spine?.text ?? '',
      empty: nodes.length === 0,
    };
  }

  /** True if this tree was promoted from a commit rather than requested. */
  get reRooted(): boolean {
    return this.tree?.reRooted ?? false;
  }

  /**
   * Which tree renders: the live one as soon as it has a phrase, and the one it
   * replaced until then. Sealing counts as having arrived even with nothing to show —
   * a stream that returned no phrase is an empty graph, not a reason to keep showing
   * a prefix the buffer has moved past.
   *
   * Only rendering reads this. A hotkey resolves against the live tree, so holding a
   * superseded one on screen cannot make it pressable: it is painted stale, because its
   * own prefix is what the renderer compares, and `commit` refuses it for the same
   * reason.
   */
  private visible(): Tree | null {
    const tree = this.tree;
    if (!tree) return null;
    if (hasPhrase(tree) || tree.spineSealed) return tree;
    return this.shown ?? tree;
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

/** Whether this tree has anything readable on screen yet. */
function hasPhrase(tree: Tree): boolean {
  return (tree.branches.get(slotKey(SPINE))?.text ?? '') !== '';
}

function setBranch(tree: Tree, branch: Branch): void {
  tree.branches.set(slotKey(branch.slot), branch);
}

function toNode(branch: Branch, prefix: string): GraphNode | null {
  const code = codeForSlot(branch.slot);
  if (!code) return null;

  // A branch that finishes a word the user was part-way through typing reads as a
  // fragment on its own, so the typed part is carried into the label. Display only —
  // `text` stays verbatim.
  const continuesWord = branch.text !== '' && !/^\s/.test(branch.text) && /\S$/.test(prefix);
  const carried = continuesWord ? (/(\S+)$/.exec(prefix)?.[1] ?? '') : '';

  return {
    slot: branch.slot,
    status: branch.status,
    text: branch.text,
    label: branch.text.replace(/^\s+/, ''),
    carried,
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
