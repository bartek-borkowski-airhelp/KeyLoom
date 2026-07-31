/**
 * Cut the buffer back to a point the tokenizer agrees with, and say what was cut.
 *
 * ── The failure this exists for ──
 *
 * People type letters; the model reads tokens. Sending the buffer verbatim while the user
 * is part-way through a word hands the model a token sequence that essentially never
 * occurs in training, and its distribution collapses to noise. Measured on `llama-3.2-1b`,
 * with the template's own tokens discounted:
 *
 *   "Hello world"      → " world" is ONE token
 *   "Hello worl"       → " wor" + "l", two tokens
 *
 * Once `" wor"` has been emitted, `" world"` is unreachable — it is a different token id,
 * not a longer version of what is already there. So the model cannot finish the word the
 * user is visibly typing, and answers something else entirely: the top five continuations
 * of `"Hello worl"` are `","`, `"\n"`, `"D"`, `"wide"`, `"!"`. No `"d"` anywhere. The same
 * failure hits a trailing space — `"Hello "` predicts `"2022"`, because the space is its
 * own token rather than the front of `" world"`.
 *
 * ── Why a regex is enough, and a 128k vocab is not needed ──
 *
 * Llama-3 uses tiktoken-style BPE: a regex pretokenizer splits the text into chunks first,
 * and merges only ever run *inside* a chunk. So every chunk but the last tokenizes
 * identically no matter what is typed next, and the instability is confined to the trailing
 * chunk. Measured, again in prompt tokens:
 *
 *   "Hello world"      5      " world" = 1 token
 *   "Hello world foo"  6      " world" still 1 token with " foo" after it  ← stable
 *   "Hello worlds"     5      " worlds" = 1 token                          ← last chunk moved
 *
 * Cutting exactly the trailing chunk is therefore both necessary and sufficient, and
 * finding it needs the split rule rather than the vocabulary. The rule below is coarser
 * than llama-3's true regex, which also splits digit runs in threes and punctuation runs
 * separately — and coarser is the safe direction, because over-cutting only widens the
 * fragment that has to be matched, while under-cutting is the bug itself.
 *
 * LM Studio exposes no tokenize endpoint to do better with: `/v1/tokenize`,
 * `/api/v0/tokenize` and `/tokenize` all answer `200` carrying
 * `{"error":"Unexpected endpoint or method"}`.
 *
 * ── What the caller does with the fragment ──
 *
 * The fragment is not thrown away — it is exactly what the store already means by `typed`,
 * so a tree grown for the healed prompt and filtered by the fragment is valid for the real
 * buffer, and every branch commits only the part not yet typed. Which means the healed
 * prompt for a word being typed is *the prompt the tree on screen was already grown from*,
 * and healing pays for itself twice: the graph stops being replaced by noise, and the
 * prompt stops moving for the whole width of a word, so the KV cache survives the word
 * rather than being invalidated by every keystroke in it.
 *
 * Text the *model* produced needs none of this. A committed hop is verbatim model output,
 * so it is a natural tokenization boundary by construction — which is why the commit path
 * sends `buffer.prefix` unhealed, and must go on doing so or it would strip the phrase it
 * just re-rooted onto.
 */

export interface HealedPrompt {
  /** What to send the model: the buffer, cut back to a stable chunk boundary. */
  prompt: string;
  /**
   * What was cut — the unstable trailing chunk. The characters the buffer has that the
   * prompt does not, which is precisely what the tree has had typed into it.
   */
  fragment: string;
}

/**
 * The trailing chunk: a run of spaces or tabs and whatever non-space follows it.
 *
 * Newlines are deliberately excluded from the whitespace run. A line break is a hard
 * boundary the model itself will not continue across (a phrase never crosses one), so it
 * belongs to the prompt rather than to the fragment — healing it away would leave the tree
 * looking for a candidate that opens with a paragraph break, which is the one thing every
 * branch is refused for.
 */
const TRAILING_CHUNK = /[^\S\n]*\S*$/;

/** Split `text` into the part the tokenizer is sure of and the part it is not. */
export function healPrompt(text: string): HealedPrompt {
  const fragment = TRAILING_CHUNK.exec(text)?.[0] ?? '';
  const prompt = text.slice(0, text.length - fragment.length);

  // Nothing to heal, or nothing left to heal *with*. A buffer that is one unfinished word
  // has no earlier context to condition on, so cutting it back would trade a mis-tokenized
  // prompt for an empty one — no improvement, and no graph at all. Send it as it is; with
  // no preceding token there is nothing for the trailing one to have been merged out of.
  if (fragment === '' || prompt.trim() === '') return { prompt: text, fragment: '' };

  return { prompt, fragment };
}
