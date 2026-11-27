/**
 * 工具调用第一次出现时的助手消息归属。
 *
 * steering 会在工具完成事件到达前切换 active assistant；因此归属必须按工具 id
 * 首次登记并保持不变，不能在延迟输出刷新时重新读取当前轮次。
 */
export class ToolTurnOwner<T> {
  private readonly owners = new Map<string, T>();

  remember(id: string, turn: T): void {
    if (!id || this.owners.has(id)) return;
    this.owners.set(id, turn);
  }

  for(id: string): T | undefined {
    return this.owners.get(id);
  }

  forget(id: string): void {
    this.owners.delete(id);
  }

  clear(): void {
    this.owners.clear();
  }

  clearSteeringSink(): void {
    this.owners.clear();
  }
}
