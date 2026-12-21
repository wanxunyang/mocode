/** One local timing span per accepted instruction. No audio, text or conversation identifiers. */
export class LiveTiming {
  private start?: number;
  private tools = 0;
  private sequence = 0;
  constructor(private readonly emit = (metrics: Record<string, number | string>) => console.info('[Live timing]', JSON.stringify(metrics))) {}

  submission(endedAt: number, asrMs: number, judgeMs: number, now = Date.now()) {
    this.start = endedAt;
    this.tools = 0;
    this.emit({ sequence: ++this.sequence, event: 'submitted', asrMs, judgeMs, submitMs: now - endedAt });
  }

  observe(event: string, now = Date.now()) {
    if (this.start === undefined) return;
    const elapsedMs = now - this.start;
    if (event === 'tool_started') {
      if (++this.tools === 1) this.emit({ sequence: this.sequence, event, elapsedMs });
    } else if (['run_completed', 'run_failed', 'run_aborted', 'host_exit'].includes(event)) {
      this.emit({ sequence: this.sequence, event, elapsedMs, tools: this.tools });
      this.start = undefined;
    }
  }
}

// SenseVoice 不返回校准置信度；只接受两次递增窗口均独立命中的完整制止短语。
export class StopPrefix {
  private candidate = '';
  private held = false;
  observe(text: string | null): boolean {
    if (this.held) return false;
    const normalized = text?.replace(/[\s\p{P}]/gu, '') ?? '';
    const next = /^(停|停停|停停停|停下|停一下|停下来|先停|先停一下|停止|停止操作|别点|先别点|别动|先别动|别发|先别发|别发送|等一下|等等|stop)$/iu.test(normalized) ? normalized : '';
    this.held = !!next && next === this.candidate;
    this.candidate = next;
    return this.held;
  }
}
