/** One of the top-k alternatives the model considered at a single position. */
export interface Alternative {
  token: string;
  logprob: number;
  /** `Math.exp(logprob)` — precomputed because fork detection thresholds on it. */
  probability: number;
}

/**
 * A single generated token plus the alternatives it beat. This is the tree
 * skeleton: one request yields the greedy spine *and* the fork candidates at every
 * position along it, for free (DESIGN.md §9).
 */
export interface PredictedToken {
  token: string;
  logprob: number;
  probability: number;
  /** Top-k at this position, descending by logprob. Includes the chosen token. */
  alternatives: Alternative[];
}

/** Emitted for each token as it streams in. */
export interface PredictionChunk {
  /** The newly arrived token. */
  token: PredictedToken;
  /** Everything generated so far this request, concatenated. */
  text: string;
  /** ms from request dispatch to the first token. Identical on every chunk. */
  ttftMs: number;
}

export interface PredictionResult {
  text: string;
  tokens: PredictedToken[];
  ttftMs: number;
  totalMs: number;
  /**
   * The model the server actually used. LM Studio silently substitutes the loaded
   * model when the requested id doesn't resolve, so this is worth comparing against
   * `config.model` — serving an instruct model in place of a base one corrupts fork
   * placement without producing any error (DESIGN.md §5).
   */
  servedModel: string;
}

/** Why a prediction failed, in terms the UI can act on. */
export type PredictionErrorKind =
  | 'unreachable' // LM Studio isn't running, or isn't serving on this port
  | 'no-model' // server is up but the configured model isn't loaded
  | 'no-logprobs' // server answered without top-k — the §6 contract regressed
  | 'protocol'; // malformed stream, unexpected shape

export class PredictionError extends Error {
  constructor(
    readonly kind: PredictionErrorKind,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'PredictionError';
  }
}
