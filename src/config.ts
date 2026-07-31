/**
 * Every knob that points at the inference backend lives here. Nothing else in the
 * app should name a host, a port, or a model id — swapping LM Studio for Ollama or
 * `llama-server` is meant to be a base-URL change, not a refactor (DESIGN.md §4).
 */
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

  /** Alternatives per position — the free fork skeleton (DESIGN.md §3, §9). */
  topLogprobs: 5,

  /**
   * Idle time after a keystroke before a request goes out. Typing filters the live
   * tree; regeneration runs behind it (DESIGN.md §7).
   */
  debounceMs: 120,
} as const;
