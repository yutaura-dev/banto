/** 動いている仕事 1 つ分の枠の持ち方。待ちのあいだ枠を返すので、持っているとは限らない。 */
type Slot = { held: boolean; suspensions: number; ended: boolean };

// 同じスレッドを直列にする理由: 同じセッションを 2 つの claude -p が同時に再開すると、会話の記録が壊れうるため。
export class WorkQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly active = new Map<string, Slot>();
  // 待ちから戻る仕事を新しい仕事より先に通す理由: 主人が答えたあとの続きは、まだ始まっていない仕事より先に片付けたいため
  private readonly resuming: (() => void)[] = [];
  private readonly starting: (() => void)[] = [];
  private running = 0;
  private draining = false;

  constructor(private readonly maxConcurrency: number) {}

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    // 前の仕事を待ってから枠を取る。順序を逆にすると、待っているだけの仕事が枠を塞いでしまう。
    const result = previous.catch(() => {}).then(() => this.withSlot(key, task));
    const tail = result.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }

  /**
   * そのキーで動いている仕事の枠を、waiting が決着するまで返す。決着したら枠を取り直してから結果を返す。
   * 承認や相談を待つ手代が枠を塞ぎ、ほかの依頼が詰まらないようにするため（ADR-0027）。
   * 仕事の外から呼ばれたときは、枠に触れずに waiting を返す。
   */
  async releaseWhile<T>(key: string, waiting: Promise<T>): Promise<T> {
    const slot = this.active.get(key);
    if (slot === undefined) return waiting;
    slot.suspensions++;
    if (slot.held) {
      slot.held = false;
      this.releaseSlot();
    }
    try {
      return await waiting;
    } finally {
      slot.suspensions--;
      // 重なった待ちの最後が終わったときだけ取り直す。途中で取り直すと、まだ待っている間に枠を塞ぐため
      if (slot.suspensions === 0) await this.reacquire(slot);
    }
  }

  /** そのキーの仕事が動いているか、順番を待っているか。承認や相談を待つ手代も、仕事の中で待つので busy になる。 */
  isBusy(key: string): boolean {
    return this.tails.has(key);
  }

  /** いま使われている枠の数。待ちのあいだ枠を返している仕事は数えない。 */
  get slotsInUse(): number {
    return this.running;
  }

  /** いま積まれている仕事がすべて終わったら解決する。 */
  async idle(): Promise<void> {
    while (this.tails.size > 0) await Promise.all(this.tails.values());
  }

  /**
   * 止めるときに呼ぶ。待ちから戻る仕事は枠の空きを待たずに続けさせ、積まれている仕事がすべて終わったら解決する。
   * 空きを待たせない理由: 取り消されてすぐ終わるだけの手代を待たせると、再起動が猶予の長さまで止まるため（ADR-0027）
   */
  drain(): Promise<void> {
    this.draining = true;
    for (const wake of this.resuming.splice(0)) {
      this.running++;
      wake();
    }
    return this.idle();
  }

  private async withSlot<T>(key: string, task: () => Promise<T>): Promise<T> {
    await this.acquire(this.starting);
    const slot: Slot = { held: true, suspensions: 0, ended: false };
    this.active.set(key, slot);
    try {
      return await task();
    } finally {
      slot.ended = true;
      this.active.delete(key);
      if (slot.held) {
        slot.held = false;
        this.releaseSlot();
      }
    }
  }

  private async reacquire(slot: Slot): Promise<void> {
    if (slot.ended || slot.held) return;
    if (this.draining) this.running++;
    else await this.acquire(this.resuming);
    if (slot.ended || slot.held || slot.suspensions > 0) this.releaseSlot();
    else slot.held = true;
  }

  // 空きがあればその場で数え、無ければ枠を空けた側が数えてから起こす。
  // 起こされた側で数えない理由: 起こされるまでのすき間に別の呼び出しが空きを見つけ、上限を超えて取りうるため
  private async acquire(line: (() => void)[]): Promise<void> {
    if (this.running < this.maxConcurrency && this.resuming.length === 0 && this.starting.length === 0) {
      this.running++;
      return;
    }
    await new Promise<void>((resolve) => line.push(resolve));
  }

  private releaseSlot(): void {
    this.running--;
    while (this.running < this.maxConcurrency) {
      const wake = this.resuming.shift() ?? this.starting.shift();
      if (wake === undefined) return;
      this.running++;
      wake();
    }
  }
}
