/**
 * Every knob that points at the inference backend lives here. Nothing else in the
 * app should name a host, a port, or a model id — swapping LM Studio for Ollama or
 * `llama-server` is meant to be a base-URL change, not a refactor (DESIGN.md §4).
 *
 * The fork-detection knobs live here too, for the same reason: they decide where the
 * graph branches, so they are the ones worth tuning, and tuning is impossible if
 * they are buried as literals at a call site.
 */

/**
 * Which signal decides that the model was uncertain enough to branch.
 *
 * `top1` thresholds the probability of the token actually taken. `entropy` looks at
 * the whole returned distribution instead, which is the better instrument once
 * tuning seriously: top-1 alone cannot tell "two good options" (branch here) from
 * "one good option and a long tail" (don't), because both can sit at p≈0.5
 * (DESIGN.md §3). Left at `top1` because that is the calibration the thresholds
 * below were picked against.
 */
export type ForkMetric = 'top1' | 'entropy';

export const config = {
  /**
   * OpenAI-shaped API root, reached through the dev-server proxy declared in
   * `vite.config.ts`. It is a same-origin path rather than `http://localhost:1234`
   * because LM Studio serves no CORS headers, so a browser blocks the direct call
   * even while `curl` succeeds — see the comment in `vite.config.ts`.
   *
   * The backend host lives in the proxy `target`. Changing backends is still a
   * one-line change; it's just that line rather than this one.
   */
  baseUrl: '/api/model/v1',

  /**
   * A *base* (non-instruct) GGUF. Instruct models answer text instead of continuing
   * it, and their RLHF-skewed distributions corrupt fork placement (DESIGN.md §5).
   */
  model: 'llama-3.2-1b',

  /** Tokens per request. Fork detection will cut the stream well before this. */
  maxTokens: 16,

  /** Greedy. Fork placement reads the distribution; sampling would hide it. */
  temperature: 0,

  /**
   * Every other sampler, neutralised — because `temperature: 0` is not on its own enough.
   *
   * LM Studio applies a repetition penalty by default (1.1) and does *not* reflect it in
   * the logprobs it reports. Measured on `llama-3.2-1b` continuing `"Hello wor"`, the
   * server served `" What"` at logprob -2.56 while listing `" I"` at -0.95 in that same
   * position's own `top_logprobs`; sending `repeat_penalty: 1` makes it serve `" I"`.
   *
   * That breaks two things at once, and neither of them looks like a bug. The home row is
   * *defined* as the model's most likely continuation (DESIGN.md §10), and a penalty steers
   * it off that wherever a word repeats — which, in a continuation of the user's own prose,
   * is constantly. And fork detection compares the taken token's probability against
   * un-penalised alternatives, so at exactly those positions it reads an uncertainty the
   * model never had and branches on the discrepancy.
   *
   * Samplers are not prompt content, so none of this perturbs the prefix or costs a cache
   * hit. Re-check after an LM Studio upgrade: the defaults are theirs, not ours, and the
   * failure is silent in both directions.
   */
  samplers: {
    repeat_penalty: 1,
    presence_penalty: 0,
    frequency_penalty: 0,
    top_p: 1,
    min_p: 0,
    top_k: -1,
  },

  /**
   * Alternatives per position — the free fork skeleton (DESIGN.md §3, §9).
   *
   * 20, which is LM Studio's hard ceiling (`21` errors with `'top_logprobs' must be an
   * integer between 0 and 20`). Far more than the two the grid can show, and that is the
   * point: the extra ranks are not there to be *offered*, they are there to be *matched*.
   * A word the user is typing has to be somewhere in this list or typing cannot steer the
   * tree onto it at all — and it sits much further down than a fork's own runners-up.
   * Measured after `"Hello"`: `","` is rank 1 at 0.38, and `" world"` is rank 9 at 0.014.
   * At 5, typing `wor` filtered the graph to nothing.
   *
   * Costs no latency — it is the same request, and the tail is discarded unless typing
   * reaches for it.
   */
  topLogprobs: 20,

  /**
   * Idle time after a keystroke before a request goes out. Typing filters the live
   * tree; regeneration runs behind it (DESIGN.md §7).
   */
  debounceMs: 120,

  /**
   * How many columns of graph the grid may hold — graph depth, since keyboard column
   * *is* depth (DESIGN.md §10). A column is one hop, so this is also the most hops a
   * single keypress can commit.
   *
   * Clamped to the keys that exist (`MAX_GRID_DEPTH`, 4): a node with no hotkey would be
   * readable and unpressable, which is worse than absent.
   *
   * `maxDepth: 1` is the degrade-safe configuration (DESIGN.md §13): the whole loop
   * runs — fork detection, spatial layout, hotkey commit, re-rooting — with only the
   * first column, and nothing about deeper expansion to go wrong. It is the setting to
   * come back to, as a one-line change, if the deeper columns misbehave.
   */
  maxDepth: 4,

  /** See `ForkMetric`. */
  forkMetric: 'top1' as ForkMetric,

  /**
   * `top1`: branch where the taken token's probability fell below this. 0.6 is the
   * starting point from DESIGN.md §3 — high enough that near-certain words don't
   * burn a hop, low enough to catch real phrasing choices.
   */
  forkTop1Probability: 0.6,

  /** `entropy`: branch where the returned distribution exceeds this many bits. */
  forkEntropyBits: 1,

  /**
   * A runner-up must be at least this probable to be offered as a branch. Guards the
   * failure `top1` cannot see on its own: at p=0.55 with a second choice at p=0.02
   * there is no phrasing decision, just a long tail, and offering it spends a request
   * and a hotkey on a phrase nobody wants.
   */
  minAlternativeProbability: 0.05,

  /**
   * The same floor, for a candidate the user has already started typing.
   *
   * Two different questions, so two different thresholds. Unprompted, offering a 1%
   * continuation spends a hotkey and a request on a phrase nobody asked for, and 0.05 is
   * the guard against that. But once `wor` is in the buffer, `" world"` at 0.014 is not a
   * guess about what the user wants — it is a *confirmation*, and the model's prior
   * ranking has been superseded by evidence. Holding it to the unprompted floor would
   * refuse to complete the word the user is visibly typing, which is the one thing typing
   * ought to be able to steer.
   *
   * Low rather than zero: consistency with the typed characters is doing the filtering
   * here, and it is a far sharper instrument than probability. This only keeps outright
   * numerical noise out of a slot.
   */
  minTypedAlternativeProbability: 0.001,

  /**
   * Words per node, at most. A hop that commits a whole clause undermines the
   * deterministic control the project exists for (DESIGN.md §3), and an eight-word
   * label is no longer glanceable.
   */
  maxPhraseWords: 6,

  /**
   * Words per node, at least — a floor on how early a fork may cut.
   *
   * Calibrated, not guessed. `llama-3.2-1b` turns out to be diffuse: measured over a
   * 16-token continuation, only 2 of 16 positions had a top-1 probability above 0.6,
   * with most sitting between 0.11 and 0.36. Uncertainty at nearly every position
   * means a cut at nearly every position, and without a floor every node came out one
   * word long — which throws away the entire premise that a keypress is worth several
   * words.
   *
   * A floor is the right lever rather than a lower threshold: it keeps the branch
   * point at the first genuine decision instead of sliding it to wherever the
   * threshold happens to bite, and it needs no re-tuning on a sharper model, where it
   * simply stops binding. Cuts still land on uncertainty — confident positions inside
   * the floor are skipped, not cut at — so this is not a fixed chunk size.
   */
  minPhraseWords: 3,

  /** Runners-up offered per fork — the upper and lower grid rows. */
  maxSiblings: 2,

  /**
   * Tokens a promoted tail must carry to be worth re-rooting from rather than
   * refetching. Below this the spine phrase can't be cut from it at all, so the
   * saved request is not saved, just deferred.
   */
  minPromotedTokens: 4,

  /**
   * How many times the spine window may be extended, *per column*, when it ran out
   * before that column's phrase was settled. Each extension is one serialized request
   * (DESIGN.md §9), so this is a latency ceiling, not a quality knob.
   *
   * Per column rather than per tree because the home row is cut out of one continuous
   * token run: a 16-token window usually covers two or three columns outright, and the
   * budget only has to grow with depth for the case where it doesn't. At `maxDepth: 1`
   * the ceiling is exactly what it was before deeper columns existed.
   */
  maxSpineExtensions: 2,

  /**
   * Artificial delay in front of every request, in milliseconds. Zero in normal use.
   *
   * A development instrument, and the one this project actually needs, because the property
   * being checked is invisible at the speed the backend really runs: at ~47 ms a request the
   * whole grid lands inside one blink, so an ordering that spent the first five requests on
   * column 4 would look identical to one that spent them on column 1. Turned up to a few
   * hundred milliseconds, the queue's priorities are legible as they happen — hotkeys light
   * shallowest-first, the graph stays pressable throughout, and typing still cancels
   * instantly (DESIGN.md §9).
   *
   * Set it live from devtools rather than editing this file:
   *
   *   keyloom.config.slowRequestMs = 400
   *
   * Typed `number` rather than the literal `0` precisely so that stays honest.
   */
  slowRequestMs: 0 as number,
} as const;
