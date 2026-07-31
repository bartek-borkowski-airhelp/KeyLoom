/**
 * Milestone 1 wiring: buffer → debounce → PredictionSource → ghost text.
 *
 * This is the vertical slice from issue #1. There is no graph, no hotkeys and no
 * scheduler yet — the point is to prove the assistant-prefill contract and the
 * stream/abort plumbing inside the app. The dataflow is already the one-directional
 * shape the full architecture calls for: input mutates state, state drives
 * generation, generation results render.
 */
import './style.css';
import { config } from './config.ts';
import { PredictionSource } from './prediction/PredictionSource.ts';
import { PredictionError, type PredictedToken } from './prediction/types.ts';
import { BufferView } from './ui/BufferView.ts';
import { StatusBar } from './ui/StatusBar.ts';

const root = document.querySelector<HTMLDivElement>('#app');
if (!root) throw new Error('#app not found');

root.innerHTML = `
  <header class="masthead">
    <h1>KeyLoom</h1>
    <p>Type — the model's continuation appears as ghost text at the caret.</p>
  </header>
`;

const status = new StatusBar(root);
const source = new PredictionSource();

/**
 * Parsed top-k, kept for the fork detection that lands next. Nothing consumes it
 * yet; it's held (and exposed on `window.keyloom`) so the contract stays verifiable
 * from the console rather than only from a probe script.
 */
let lastTokens: PredictedToken[] = [];

let inFlight: AbortController | null = null;
let debounceTimer: number | undefined;
/**
 * The prefix of the last request that actually reached the model — used to tell a
 * warm hop from a cold one. Only a completed request prefills the KV cache, so this
 * is written on success, never at dispatch.
 */
let lastPrompt = '';

const view = new BufferView(root, {
  onPrefixChange: (prefix) => schedule(prefix),
});
view.focus();

function schedule(prefix: string): void {
  // Supersede immediately: because LM Studio serializes requests, an un-cancelled
  // stale request delays every live one behind it.
  inFlight?.abort();
  inFlight = null;
  window.clearTimeout(debounceTimer);

  if (prefix.trim().length === 0) {
    view.setGhost('');
    status.set('idle', 'Ready');
    status.clearLatency();
    return;
  }

  debounceTimer = window.setTimeout(() => void predict(prefix), config.debounceMs);
}

async function predict(prefix: string): Promise<void> {
  const controller = new AbortController();
  inFlight = controller;

  // A prompt that extends the previous one leaves the KV cache prefix intact, so
  // this hop should land in the warm band. Typing mid-buffer or deleting won't.
  const warm = lastPrompt !== '' && prefix.startsWith(lastPrompt);

  status.set('busy', 'Predicting…');
  // The previous ghost is deliberately left on screen until the first token of the
  // new one arrives. Blanking it here would make the suggestion flicker on every
  // keystroke, which is the passive-autocomplete feel the project exists to avoid
  // (DESIGN.md §7).

  try {
    const result = await source.predict(prefix, {
      signal: controller.signal,
      onChunk: ({ text }) => {
        if (controller.signal.aborted) return;
        view.setGhost(text);
      },
    });

    if (controller.signal.aborted) return;

    // The ghost was built up by `onChunk`, but a stream can finish having emitted
    // no content at all (an immediate EOS, or a body carrying only `[DONE]`).
    // Without this the previous prefix's ghost would survive a successful empty
    // response and read as a fresh suggestion for text the model never proposed.
    view.setGhost(result.text);

    lastPrompt = prefix;
    lastTokens = result.tokens;

    const tokensPerSecond = result.tokens.length / Math.max(result.totalMs - result.ttftMs, 1) * 1000;
    if (result.servedModel !== config.model) {
      // LM Studio substitutes the loaded model rather than erroring. Silently
      // swapping a base model for an instruct one would show up as bad fork
      // placement, not as a failure — so say it out loud.
      status.set(
        'error',
        `Server answered with "${result.servedModel}", not "${config.model}".`,
        `Load it with: lms load ${config.model} --gpu max -y`,
      );
    } else {
      status.set('ok', warm ? 'Warm (prefix cache hit)' : 'Cold');
    }
    status.showLatency(result.ttftMs, tokensPerSecond, warm);
    console.info(
      `[keyloom] ${warm ? 'warm' : 'cold'} · TTFT ${result.ttftMs.toFixed(1)} ms · ` +
        `${result.tokens.length} tok in ${result.totalMs.toFixed(1)} ms`,
      { forks: forkSummary(result.tokens) },
    );
  } catch (error) {
    if (controller.signal.aborted) return;
    view.setGhost('');
    status.clearLatency();

    if (error instanceof PredictionError) {
      status.set('error', error.message, error.hint);
      console.error(`[keyloom] ${error.kind}: ${error.message}`, error.hint ?? '');
    } else {
      status.set('error', 'Unexpected prediction failure.', String(error));
      console.error('[keyloom] unexpected', error);
    }
  } finally {
    if (inFlight === controller) inFlight = null;
  }
}

/**
 * Where the model was uncertain, and what it nearly said instead. Not used to build
 * anything yet — it's the console-visible proof that top-k is arriving.
 */
function forkSummary(tokens: PredictedToken[]): Array<{ at: string; p: string; alts: string[] }> {
  return tokens
    .filter((token) => token.probability < 0.6)
    .map((token) => ({
      at: token.token,
      p: token.probability.toFixed(2),
      alts: token.alternatives.slice(1).map((alt) => alt.token),
    }));
}

// Inspection handle. Handy for confirming the §6 contract from devtools.
Object.defineProperty(window, 'keyloom', {
  value: { config, get lastTokens() { return lastTokens; } },
});
