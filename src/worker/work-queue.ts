// 同じスレッドを直列にする理由: 同じセッションを 2 つの claude -p が同時に再開すると、会話の記録が壊れうるため。
export class WorkQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly waitingForSlot: (() => void)[] = [];
  private running = 0;

  constructor(private readonly maxConcurrency: number) {}

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    // 前の仕事を待ってから枠を取る。順序を逆にすると、待っているだけの仕事が枠を塞いでしまう。
    const result = previous.catch(() => {}).then(() => this.withSlot(task));
    const tail = result.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  /** そのキーの仕事が動いているか、順番を待っているか。相談を待つ手代は、仕事の中で待つので busy になる。承認は待たずに run を終えるので、承認待ちだけの手代は busy ではない（ADR-0027）。 */
  isBusy(key: string): boolean {
    return this.tails.has(key);
  }

  /** いま積まれている仕事がすべて終わったら解決する。 */
  async idle(): Promise<void> {
    while (this.tails.size > 0) await Promise.all(this.tails.values());
  }

  private async withSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.running >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.waitingForSlot.push(resolve));
    }
    this.running++;
    try {
      return await task();
    } finally {
      this.running--;
      this.waitingForSlot.shift()?.();
    }
  }
}
