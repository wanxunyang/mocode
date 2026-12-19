export type DesktopActivity = 'computer' | 'run_flow';

function toolName(payload: Record<string, unknown>): DesktopActivity | undefined {
  let name = payload.name;
  if (name === 'defer_execute') {
    const args = payload.arguments;
    try { name = (typeof args === 'string' ? JSON.parse(args) : args)?.tool; }
    catch { return; }
  }
  if (name === 'computer' || name === 'run_flow') return name;
}

/** Host instances can overlap during restarts. Keep only call IDs and allowlisted labels. */
export class DesktopActivityTracker {
  private readonly active = new Map<object, Map<string, DesktopActivity>>();
  private visible?: DesktopActivity;
  constructor(private readonly render: (name?: DesktopActivity) => void) {}

  receive(host: object, event?: string, payload: Record<string, unknown> = {}): void {
    if (event === 'tool_started' && typeof payload.id === 'string') {
      const name = toolName(payload);
      if (!name) return;
      const calls = this.active.get(host) ?? new Map<string, DesktopActivity>();
      calls.set(payload.id, name);
      this.active.set(host, calls);
    } else if (event === 'tool_completed' && typeof payload.id === 'string') {
      const calls = this.active.get(host);
      if (!calls?.delete(payload.id)) return;
      if (!calls.size) this.active.delete(host);
    } else if (event === 'run_completed' || event === 'run_failed' || event === 'run_aborted' || event === 'run_idle' || event === 'host_exit') {
      this.active.delete(host);
    } else return;
    const current = [...this.active.values()].at(-1);
    const next = current && [...current.values()].at(-1);
    if (next !== this.visible) {
      this.visible = next;
      this.render(next);
    }
  }
}
