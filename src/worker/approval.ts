export type ApprovalOutcome = { kind: "allow"; by: string } | { kind: "deny"; by: string } | { kind: "expired" } | { kind: "cancelled" };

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

  /** banto を止めるときに、待っている承認をすべて取り消す。取り消した操作は実行しない。 */
  cancelAll(): void {
    for (const finish of [...this.waiting.values()]) finish({ kind: "cancelled" });
  }

  decide(id: string, userId: string, decision: "allow" | "deny"): DecideResult {
    const finish = this.waiting.get(id);
    if (finish === undefined) return "unknown";
    if (!this.approverIds.has(userId)) return "not-approver";
    finish({ kind: decision, by: userId });
    return "accepted";
  }
}

/** 許可されなかった操作について、agent に返す理由。 */
export function denialMessage(outcome: Exclude<ApprovalOutcome, { kind: "allow" }>): string {
  switch (outcome.kind) {
    case "deny":
      return "主人が拒否しました";
    case "expired":
      return "主人の承認が得られないまま期限が切れました";
    case "cancelled":
      return "banto の再起動のため取り消されました。banto が立ち上がり直したあと、この続きから再開します。この操作の代わりの手を探さず、ここで作業を止めて、短く終えてください";
  }
}
