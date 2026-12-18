export type ApprovalOutcome = { kind: "allow"; by: string } | { kind: "deny"; by: string } | { kind: "expired" };

export type DecideResult = "accepted" | "not-approver" | "unknown";

type WaitOptions = { timeoutMs?: number; signal?: AbortSignal };

// 承認できる人を引数で固定するのは、番頭や他の人が主人の代わりに承認する経路を作らないため（charter）
export class ApprovalBook {
  private readonly waiting = new Map<string, (outcome: ApprovalOutcome) => void>();

  constructor(private readonly approverIds: ReadonlySet<string>) {}

  wait(id: string, options: WaitOptions = {}): Promise<ApprovalOutcome> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => finish({ kind: "expired" });
      const finish = (outcome: ApprovalOutcome) => {
        if (!this.waiting.has(id)) return;
        this.waiting.delete(id);
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      this.waiting.set(id, finish);
      if (options.timeoutMs !== undefined) timer = setTimeout(() => finish({ kind: "expired" }), options.timeoutMs);
      if (options.signal?.aborted) finish({ kind: "expired" });
      else options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  decide(id: string, userId: string, decision: "allow" | "deny"): DecideResult {
    const finish = this.waiting.get(id);
    if (finish === undefined) return "unknown";
    if (!this.approverIds.has(userId)) return "not-approver";
    finish({ kind: decision, by: userId });
    return "accepted";
  }
}
