/**
 * Every knob that points at the inference backend lives here. Nothing else in the
 * app should name a host, a port, or a model id — swapping LM Studio for Ollama or
 * `llama-server` is meant to be a base-URL change, not a refactor (DESIGN.md §4).
 */
export const config = {
  /** OpenAI-shaped API root. LM Studio's default. */
  baseUrl: 'http://localhost:1234/v1',

  /**
   * A *base* (non-instruct) GGUF. Instruct models answer text instead of continuing
   * it, and their RLHF-skewed distributions corrupt fork placement (DESIGN.md §5).
   */
  model: 'llama-3.2-1b',

  /** Tokens per request. Fork detection will cut the stream well before this. */
  maxTokens: 16,

  /** Greedy. Fork placement reads the distribution; sampling would hide it. */
  temperature: 0,

  /** Alternatives per position — the free fork skeleton (DESIGN.md §3, §9). */
  topLogprobs: 5,

  /**
   * Idle time after a keystroke before a request goes out. Typing filters the live
   * tree; regeneration runs behind it (DESIGN.md §7).
   */
  debounceMs: 120,
} as const;
