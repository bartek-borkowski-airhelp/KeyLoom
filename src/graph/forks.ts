/**
 * Streamed tokens → one readable phrase, plus the point where it branches.
 *
 * This is the module the graph's shape comes from, so it's worth being precise about
 * what it does and does not do.
 *
 * ── Where a phrase ends ──
 *
 * A node holds as many tokens as the model was confident about and is cut where the
 * model became genuinely uncertain, because that is where a phrasing decision
 * actually exists (DESIGN.md §3). Fixed word-sized chunks would fork on word
 * boundaries whether or not a choice lives there, spending a hop on words the model
 * was 99% sure about; single tokens would be unreadable.
 *
 * ── Why cuts only land on word boundaries ──
 *
 * Model tokens are subword fragments. `because` arrives as `bec` + `ause`, and the
 * runners-up at that position are fragments too (`due`, `and`). A label reading `bec`
 * cannot be evaluated at a glance, which defeats the entire point of a
 * high-visibility overlay — so a cut is only allowed where the text so far ends a
 * word. The cost is that a genuinely mid-word fork (`delayed` vs `delaying`) is
 * skipped rather than offered. That trade is deliberate: a missed branch is invisible,
 * a fragment label is a broken instrument.
 *
 * ── Two cuts from one scan ──
 *
 * The *first* uncertain position is the branch point: its runners-up become the
 * sibling nodes, and everything before it is text every branch shares. The phrase
 * then continues past that point along the greedy path until the *next* uncertain
 * position. So one scan yields both the spine phrase and the fork candidates, and one
 * request yields fork candidates along the entire greedy path for free (DESIGN.md §9).
 * Requests are spent only on turning a candidate token into a readable phrase.
 */
import { config } from '../config.ts';
import type { Alternative, PredictedToken } from '../prediction/types.ts';

/** Why a phrase stopped where it did. Drives readiness, not just diagnostics. */
export type PhraseEnd =
  | 'fork' // the model became uncertain again — the next decision point
  | 'sentence' // the previous token closed a sentence
  | 'break' // a line break; a phrase never crosses one
  | 'budget' // `maxPhraseWords` reached
  | 'exhausted'; // the token window ran out — more tokens could still extend this

/** A position where the model was genuinely undecided, and what it nearly said. */
export interface Fork {
  /** Index of the token the model was unsure about. */
  index: number;
  /** Probability of the token it actually took. */
  probability: number;
  /** Entropy of the returned distribution, in bits. */
  entropyBits: number;
  /**
   * The runners-up, most likely first, filtered to those probable enough to be worth
   * a hotkey. The taken token is excluded — it continues the spine.
   */
  alternatives: Alternative[];
}

export interface Phrase {
  /**
   * Tokens `[0, end)` concatenated verbatim. This is the text a node commits, so it
   * is deliberately *not* trimmed or normalised: the buffer must stay bit-identical
   * to the prompt the model saw, or the KV cache and re-rooting both break
   * (DESIGN.md §12).
   */
  text: string;
  /** Exclusive end index in the token array. */
  end: number;
  reason: PhraseEnd;
  /** The branch point at or before `end`, if the model was ever undecided. */
  fork: Fork | null;
  /**
   * True once `end` cannot move even if more tokens arrive — i.e. a real stop was
   * found rather than the window running out. A node may only become pressable when
   * this holds (or the stream has finished), since a phrase that is still growing is
   * not the text the user read.
   */
  settled: boolean;
}

export interface CutOptions {
  /**
   * Text these tokens continue. Only its last character matters: it decides whether
   * token 0 sits on a word boundary, and therefore whether the branch point may be
   * at the very start of the continuation.
   */
  precedingText?: string;
  minWords?: number;
  maxWords?: number;
  metric?: typeof config.forkMetric;
  top1Probability?: number;
  entropyBits?: number;
  minAlternativeProbability?: number;
  maxAlternatives?: number;
}

/** Cut one phrase out of a token run. See the module comment for the rules. */
export function cutPhrase(tokens: PredictedToken[], options: CutOptions = {}): Phrase {
  const maxWords = options.maxWords ?? config.maxPhraseWords;
  const minWords = Math.min(options.minWords ?? config.minPhraseWords, maxWords);
  const preceding = options.precedingText ?? '';

  let fork: Fork | null = null;
  let words = 0;

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token) break;
    const previous = index > 0 ? tokens[index - 1] : undefined;

    // A phrase never crosses a line break: the model is starting a new paragraph, not
    // continuing this one. Including at index 0, where it means this run continues
    // nothing at all and the phrase comes out empty — a node that offers a paragraph
    // break offers nothing, and it would commit the break into the middle of a sentence.
    // The case is easy to miss because it needs a run that *begins* at a break, which is
    // what an expansion's own tokens do when the model has decided the text is finished.
    if (token.token.includes('\n')) return cut(tokens, index, 'break', fork);
    if (previous && endsSentence(previous)) return cut(tokens, index, 'sentence', fork);

    if (opensWord(token, index, preceding)) {
      if (index > 0 && words >= maxWords) return cut(tokens, index, 'budget', fork);
      words++;

      const candidate = forkAt(tokens, index, options);
      if (candidate) {
        // The first undecided position is the branch point; the next one past the word
        // floor ends the phrase, since it is the next decision the user gets offered.
        if (!fork) fork = candidate;
        else if (words > minWords) return cut(tokens, index, 'fork', fork);
      }
    }
  }

  // The window ran out. Back off to the last completed word so nothing on screen
  // trails a fragment, and stay unsettled so the caller knows to fetch more.
  return cut(tokens, lastWordBoundary(tokens, tokens.length, preceding), 'exhausted', fork);
}

/**
 * Largest word-opening index at or below `end` — where a phrase whose window ran out
 * has to be cut back to. `0` when no word completes inside the window, which renders
 * as nothing at all; that is the intended outcome, since a fragment on screen is
 * worse than a slot that fills a token later.
 */
function lastWordBoundary(tokens: PredictedToken[], end: number, precedingText: string): number {
  for (let index = end - 1; index >= 0; index--) {
    const token = tokens[index];
    if (token && opensWord(token, index, precedingText)) return index;
  }
  return 0;
}

/** Concatenate tokens `[from, to)` exactly as the model produced them. */
export function textOf(tokens: PredictedToken[], from = 0, to = tokens.length): string {
  let text = '';
  for (let index = from; index < to; index++) text += tokens[index]?.token ?? '';
  return text;
}

function cut(
  tokens: PredictedToken[],
  end: number,
  reason: PhraseEnd,
  fork: Fork | null,
): Phrase {
  // A fork the phrase never reached is not this phrase's branch point — it belongs to
  // whatever node continues past `end`.
  const reached = fork && fork.index < end ? fork : null;
  return {
    text: textOf(tokens, 0, end),
    end,
    reason,
    fork: reached,
    settled: reason !== 'exhausted',
  };
}

/**
 * Whether the model was undecided enough at `index` to offer a branch, and if so
 * which runners-up are worth a hotkey.
 */
function forkAt(tokens: PredictedToken[], index: number, options: CutOptions): Fork | null {
  const token = tokens[index];
  if (!token) return null;

  const metric = options.metric ?? config.forkMetric;
  const entropyBits = entropyOf(token.alternatives);
  const undecided =
    metric === 'entropy'
      ? entropyBits > (options.entropyBits ?? config.forkEntropyBits)
      : token.probability < (options.top1Probability ?? config.forkTop1Probability);

  if (!undecided) return null;

  const floor = options.minAlternativeProbability ?? config.minAlternativeProbability;
  const alternatives = token.alternatives
    .filter(
      (alt) =>
        alt.token !== token.token &&
        alt.probability >= floor &&
        // A branch whose opening token is a line break is the model proposing a new
        // paragraph, and a phrase never crosses one. Offered, it would grow a label with
        // a newline inside it and commit that break into the middle of a sentence.
        !alt.token.includes('\n'),
    )
    .slice(0, options.maxAlternatives ?? config.maxSiblings);

  // Uncertainty with nothing viable to switch to is a long tail, not a decision.
  return alternatives.length > 0
    ? { index, probability: token.probability, entropyBits, alternatives }
    : null;
}

/**
 * Shannon entropy over the returned distribution, in bits.
 *
 * Necessarily an estimate: the server returns only `top_logprobs` entries, so the
 * tail is missing and this reads low. That is the right direction to be wrong in —
 * it under-reports uncertainty rather than branching on noise.
 */
export function entropyOf(alternatives: Alternative[]): number {
  let bits = 0;
  for (const alt of alternatives) {
    if (alt.probability <= 0) continue;
    bits -= alt.probability * Math.log2(alt.probability);
  }
  return bits;
}

/**
 * Whether a new word starts at `index` — the only place a cut is allowed.
 *
 * Token 0 is a boundary only if the text it continues already ended one; otherwise
 * the model is finishing a word the user started typing, and cutting there would put
 * a fragment on screen.
 */
function opensWord(token: PredictedToken, index: number, precedingText: string): boolean {
  if (index > 0) return /^\s/.test(token.token);
  return /^\s/.test(token.token) || precedingText === '' || /\s$/.test(precedingText);
}

function endsSentence(token: PredictedToken): boolean {
  return /[.!?][")'\]]?\s*$/.test(token.token);
}
