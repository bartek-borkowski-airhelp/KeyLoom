/**
 * Latency readout and error surface.
 *
 * TTFT is on screen rather than only in the console because the whole design leans
 * on warm requests landing in the 10-30 ms range (DESIGN.md §9) — if prefix caching
 * ever breaks, it should be visible while typing, not on a later profiling pass.
 */
export type StatusTone = 'idle' | 'busy' | 'ok' | 'error';

export class StatusBar {
  private readonly el: HTMLDivElement;
  private readonly message: HTMLSpanElement;
  private readonly hint: HTMLSpanElement;
  private readonly metrics: HTMLSpanElement;

  constructor(root: HTMLElement) {
    this.el = document.createElement('div');
    this.el.className = 'status';

    this.message = document.createElement('span');
    this.message.className = 'status__message';

    this.hint = document.createElement('span');
    this.hint.className = 'status__hint';

    this.metrics = document.createElement('span');
    this.metrics.className = 'status__metrics';

    this.el.append(this.message, this.hint, this.metrics);
    root.append(this.el);

    this.set('idle', 'Ready');
  }

  /**
   * What is currently being said, so a caller can decide not to talk over it.
   *
   * An error is the one tone worth protecting: the progress reports that follow it are
   * routine, and one of them landing a frame later would replace "the server answered with
   * the wrong model" with a latency figure measured against that very wrong model.
   */
  get tone(): StatusTone {
    return (this.el.dataset['tone'] as StatusTone | undefined) ?? 'idle';
  }

  set(tone: StatusTone, message: string, hint?: string): void {
    this.el.dataset['tone'] = tone;
    this.message.textContent = message;
    this.hint.textContent = hint ?? '';
  }

  showLatency(ttftMs: number, tokensPerSecond: number, cached: boolean): void {
    this.metrics.textContent = `TTFT ${ttftMs.toFixed(0)} ms · ${tokensPerSecond.toFixed(0)} tok/s`;
    this.metrics.dataset['cached'] = String(cached);
  }

  clearLatency(): void {
    this.metrics.textContent = '';
  }
}
