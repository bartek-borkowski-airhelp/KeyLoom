/**
 * The only module in the app that knows HTTP or LM Studio exists.
 *
 * ── The contract, because getting it wrong is silent (CLAUDE.md, DESIGN.md §6) ──
 *
 * LM Studio exposes per-token logprobs on `/v1/chat/completions` and nowhere else.
 * `/v1/completions` and `/api/v0/completions` take a raw prompt but return
 * `logprobs: null` *without erroring* — a regression there looks like bad
 * predictions, not like a failure.
 *
 * The chat endpoint applies a chat template, and templating a base model makes it
 * start a new sentence instead of continuing ours. The resolution: LM Studio leaves
 * a trailing `assistant` turn open, so an assistant-role message acts as a raw
 * prefill. Same buffer, three framings:
 *
 *   role: "assistant"    → " for 2 hours due to a technical issue."   ✅ continues
 *   role: "user"         → " The flight was cancelled.\nI am a human" ❌ goes meta
 *   system-steer + user  → "1,000 miles from the airport\nHuman:"     ❌ worse
 *
 * So: never send `role: "user"`, never add a system message, and never use
 * `/v1/completions`.
 *
 * ── Prefix stability is a performance invariant ──
 *
 * The message content is the buffer verbatim. Committing a hop appends to the
 * buffer, which extends the prompt prefix, so the KV cache stays valid and a hop
 * costs ~13 ms instead of a full round trip. Anything that perturbs the prefix — a
 * system message, reformatting, trimming from the front — makes every hop ~10x
 * slower. Keep this append-only.
 */
import { config } from '../config.ts';
import {
  PredictionError,
  type Alternative,
  type PredictedToken,
  type PredictionChunk,
  type PredictionResult,
} from './types.ts';

/** Shape of the streamed chunks we actually read. Narrow on purpose. */
interface StreamChunk {
  model?: string;
  choices?: Array<{
    delta?: { content?: string | null };
    finish_reason?: string | null;
    logprobs?: {
      content?: Array<{
        token: string;
        logprob: number;
        top_logprobs?: Array<{ token: string; logprob: number }>;
      }> | null;
    } | null;
  }>;
}

export interface PredictOptions {
  signal?: AbortSignal;
  /** Called once per token as it arrives. */
  onChunk?: (chunk: PredictionChunk) => void;
  /** Override `config.maxTokens` for this request. */
  maxTokens?: number;
}

export class PredictionSource {
  constructor(
    private readonly baseUrl: string = config.baseUrl,
    private readonly model: string = config.model,
  ) {}

  /**
   * Stream a continuation of `buffer`.
   *
   * `buffer` is sent verbatim as the assistant prefill — do not pre-trim, pad, or
   * annotate it at the call site.
   */
  async predict(buffer: string, options: PredictOptions = {}): Promise<PredictionResult> {
    const { signal, onChunk } = options;
    const start = performance.now();

    const response = await this.post(buffer, options, signal);
    const reader = response.body?.getReader();
    if (!reader) {
      throw new PredictionError('protocol', 'Response had no body to stream.');
    }

    const tokens: PredictedToken[] = [];
    let text = '';
    let ttftMs = 0;
    let sawLogprobs = false;
    let servedModel = this.model;

    for await (const chunk of readSse(reader, signal)) {
      if (chunk.model) servedModel = chunk.model;
      const choice = chunk.choices?.[0];
      if (!choice) continue;

      const entries = choice.logprobs?.content ?? [];
      if (entries.length > 0) sawLogprobs = true;

      // The delta carries text; the logprobs array carries the same text plus its
      // top-k. Prefer the logprobs entries so token boundaries stay authoritative,
      // and fall back to the delta only if the server omitted them entirely.
      if (entries.length > 0) {
        for (const entry of entries) {
          if (ttftMs === 0) ttftMs = performance.now() - start;
          const token = toPredictedToken(entry);
          tokens.push(token);
          text += token.token;
          onChunk?.({ token, text, ttftMs });
        }
      } else if (choice.delta?.content) {
        if (ttftMs === 0) ttftMs = performance.now() - start;
        const token: PredictedToken = {
          token: choice.delta.content,
          logprob: 0,
          probability: 1,
          alternatives: [],
        };
        tokens.push(token);
        text += token.token;
        onChunk?.({ token, text, ttftMs });
      }
    }

    if (tokens.length > 0 && !sawLogprobs) {
      // The §6 contract has regressed — most likely an LM Studio upgrade changed
      // how logprobs are surfaced. Fail loudly; this would otherwise degrade into
      // "predictions got worse" months from now.
      throw new PredictionError(
        'no-logprobs',
        'Server streamed tokens but no logprobs.',
        'Re-verify the assistant-prefill contract (docs/DESIGN.md §6) — it may have broken in an LM Studio upgrade.',
      );
    }

    return { text, tokens, ttftMs, totalMs: performance.now() - start, servedModel };
  }

  private async post(
    buffer: string,
    options: PredictOptions,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The buffer goes in verbatim, as a single assistant message. See the
        // header comment before changing anything in this body.
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: 'assistant', content: buffer }],
          logprobs: true,
          top_logprobs: config.topLogprobs,
          max_tokens: options.maxTokens ?? config.maxTokens,
          temperature: config.temperature,
          stream: true,
        }),
        ...(signal ? { signal } : {}),
      });
    } catch (cause) {
      if (isAbort(cause)) throw cause;

      // A CORS block and a dead server are indistinguishable here — both arrive as
      // a bare TypeError with no status. If the base URL is absolute, CORS is the
      // likelier of the two, since LM Studio serves no Access-Control-Allow-Origin
      // and rejects the preflight outright.
      const crossOrigin = /^https?:\/\//.test(this.baseUrl);
      throw new PredictionError(
        'unreachable',
        `Could not reach the model server at ${this.baseUrl}.`,
        crossOrigin
          ? 'This is usually CORS, not a dead server — LM Studio sends no CORS headers. Route it through the vite.config.ts proxy, or start the server with: lms server start --cors'
          : 'Start it with: export PATH="$HOME/.lmstudio/bin:$PATH" && lms server start',
      );
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const missingModel = response.status === 404 || /model/i.test(detail);
      throw missingModel
        ? new PredictionError(
            'no-model',
            `Model "${this.model}" is not loaded (HTTP ${response.status}).`,
            `Load it with: lms load ${this.model} --gpu max -y`,
          )
        : new PredictionError('protocol', `Model server returned HTTP ${response.status}.`, detail.slice(0, 200));
    }

    return response;
  }
}

function toPredictedToken(entry: {
  token: string;
  logprob: number;
  top_logprobs?: Array<{ token: string; logprob: number }>;
}): PredictedToken {
  const alternatives: Alternative[] = (entry.top_logprobs ?? []).map((alt) => ({
    token: alt.token,
    logprob: alt.logprob,
    probability: Math.exp(alt.logprob),
  }));

  return {
    token: entry.token,
    logprob: entry.logprob,
    probability: Math.exp(entry.logprob),
    alternatives,
  };
}

/** Parse an SSE byte stream into JSON chunks, stopping at `[DONE]`. */
async function* readSse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): AsyncGenerator<StreamChunk> {
  const decoder = new TextDecoder();
  let buffered = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffered += decoder.decode(value, { stream: true });

      // Events are separated by a blank line; a partial event stays buffered.
      let boundary: number;
      while ((boundary = buffered.indexOf('\n\n')) !== -1) {
        const event = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);

        const payload = event
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('');

        if (!payload) continue;
        if (payload === '[DONE]') return;

        try {
          yield JSON.parse(payload) as StreamChunk;
        } catch {
          throw new PredictionError('protocol', 'Malformed SSE payload from the model server.');
        }
      }
    }
  } finally {
    // On abort or early return, release the socket so the next request — which is
    // queued behind this one, since LM Studio serializes — isn't delayed.
    if (signal?.aborted) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}
