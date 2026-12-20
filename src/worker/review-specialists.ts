import { isSubagentTool, REVIEWER_PLUGIN_NAME } from "./reviewer-guard";

/**
 * レビュー役が起動した専門レビュワーと、その結果の記録（ADR-0038）。round のログに載せ、失敗の原因を journald から分けられるようにする。
 * statuses は、completed 以外に見たものの数。noResult は PostToolUse も PostToolUseFailure も来ていない呼び出し
 */
export type SpecialistReport = {
  launched: Record<string, number>;
  completed: number;
  statuses: { asyncLaunched: number; unknown: number; noResult: number; failed: number };
  backgroundTasksLeft: number;
  launchedAfterConclusion: number;
  concludedAlongsideLaunch: number;
  concludedUnverified: number;
  runs: { type: string; durationMs?: number; tokens?: number }[];
};

type Call = { type: string; state: "pending" | "completed" | "async-launched" | "unknown" | "failed" };

/**
 * 専門レビュワーの結果がそろったかを数える。
 * 呼び出しの ID ごとでなく種類（subagent_type）ごとにそろったかを見る理由: 一時的に失敗した呼び出しを、
 * レビュー役が同じ種類でやり直して結果を受け取れば救うため。
 * async_launched だけはやり直しで救わない理由: 背景の仕事を止める変数（根の対策）が破れたことを意味し、同じことがまた起きうるため
 */
export class SpecialistLedger {
  private readonly calls = new Map<string, Call>();
  private readonly runs: SpecialistReport["runs"] = [];
  private backgroundTasksLeft = 0;
  private concluded = false;
  private launchedAfterConclusion = 0;
  // 専門レビュワーを頼んだ API 応答の message.id、まとめの ID から書かれた応答の message.id（無ければ null）、受け付けたまとめの ID
  private readonly launchResponses = new Set<string>();
  private launchWithoutResponseId = false;
  private readonly conclusionResponses = new Map<string, string | null>();
  private readonly accepted = new Set<string>();

  constructor(private readonly warn: (...args: unknown[]) => void = console.warn) {}

  launch(toolUseId: string, input: Record<string, unknown>): void {
    if (this.concluded) this.launchedAfterConclusion += 1;
    this.calls.set(toolUseId, { type: specialistType(input.subagent_type), state: "pending" });
  }

  finish(toolUseId: string | undefined, response: unknown): void {
    const call = toolUseId === undefined ? undefined : this.calls.get(toolUseId);
    if (call === undefined) return;
    const { status, totalDurationMs, totalTokens } = (typeof response === "object" && response !== null ? response : {}) as Record<string, unknown>;
    if (status === "completed") {
      call.state = "completed";
      this.runs.push({
        type: call.type,
        ...(typeof totalDurationMs === "number" ? { durationMs: totalDurationMs } : {}),
        ...(typeof totalTokens === "number" ? { tokens: totalTokens } : {}),
      });
    } else if (status === "async_launched") {
      call.state = "async-launched";
    } else {
      call.state = "unknown";
      // 値を出す理由: SDK を上げて status の名前が変わったとき、すべてのレビューが失敗になる原因をすぐ分けられるようにするため
      this.warn("specialist reviewer returned an unknown status", { type: call.type, status: String(status) });
    }
  }

  /**
   * まとめ（StructuredOutput）を受け付けたことを記録する。以後の起動は断らせ、起きたら数える。
   * 理由: まとめは受け付けた時点の結果だけで書かれている。そのあとに足した専門レビュワーの結果は、まとめに入っていないため
   */
  conclude(toolUseId: string): void {
    this.concluded = true;
    this.accepted.add(toolUseId);
  }

  /**
   * レビュー役（subagent でない）の assistant のメッセージを読み、専門レビュワーとまとめが、どの API 応答（message.id）で頼まれたかを覚える。
   * 理由: 専門レビュワーと同じ応答に書かれたまとめは、結果を見る前に書かれている。CLI が同じ応答の Agent を最後まで動かしてから
   * まとめの hook を呼ぶと、hook の時点では数がそろって見えるため、応答の組で確かめる。
   * SDK のメッセージ単位でなく message.id で見る理由: CLI は 1 回の応答のブロックを、同じ message.id の別のメッセージに分けて流すため
   */
  observeAssistantMessage(responseId: string | undefined, content: readonly unknown[]): void {
    for (const block of content) {
      const { type, id, name } = (block ?? {}) as Record<string, unknown>;
      if (type !== "tool_use" || typeof id !== "string" || typeof name !== "string") continue;
      if (isSubagentTool(name)) {
        if (responseId === undefined) this.launchWithoutResponseId = true;
        else this.launchResponses.add(responseId);
      }
      if (name === STRUCTURED_OUTPUT) this.conclusionResponses.set(id, responseId ?? null);
    }
  }

  canLaunch(): boolean {
    return !this.concluded;
  }

  fail(toolUseId: string | undefined): void {
    const call = toolUseId === undefined ? undefined : this.calls.get(toolUseId);
    if (call !== undefined) call.state = "failed";
  }

  backgroundTasksLeftAtResult(count: number): void {
    this.backgroundTasksLeft = count;
  }

  /** まとめ（StructuredOutput）を受け付けてよいか。背景の仕事の数は result の時点でしか分からないので、ここでは見ない */
  canConclude(toolUseId?: string): boolean {
    // まだ流れに見えていないまとめはここでは通す。受け付けたあと、result の時点で必ず突き合わせる
    const pairing = toolUseId === undefined ? undefined : this.pairing(toolUseId);
    if (pairing === "alongside" || pairing === "unverified") return false;
    const { statuses } = this.report();
    // 見たことのない status を救わない理由: async_launched と同じく、結果を待つ形で動いたかを確かめられないため
    return this.calls.size > 0 && statuses.noResult === 0 && statuses.asyncLaunched === 0 && statuses.unknown === 0 && this.typesWithoutResult() === 0;
  }

  /** 結果がそろっていなければ、数だけを書いた失敗の文を返す。原因を言い切らない理由: 同じ数でも原因は版や状況で変わりうるため */
  unfinished(): string | undefined {
    const { launched, completed, statuses, backgroundTasksLeft, concludedAlongsideLaunch, concludedUnverified } = this.report();
    if (this.canConclude() && backgroundTasksLeft === 0 && this.launchedAfterConclusion === 0 && concludedAlongsideLaunch === 0 && concludedUnverified === 0) return undefined;
    return (
      "専門レビュワーの結果がそろわないまま、レビュー役が結果を返しました（" +
      `起動 ${this.calls.size} 回・${Object.keys(launched).length} 種類、completed ${completed}、結果の無い種類 ${this.typesWithoutResult()}、` +
      `async_launched ${statuses.asyncLaunched}、見たことのない status ${statuses.unknown}、結果が来ていない ${statuses.noResult}、失敗 ${statuses.failed}、` +
      `残った背景の仕事 ${backgroundTasksLeft}、まとめのあとの起動 ${this.launchedAfterConclusion}、頼んだのと同じメッセージのまとめ ${concludedAlongsideLaunch}、組を確かめられないまとめ ${concludedUnverified}）`
    );
  }

  report(): SpecialistReport {
    const launched: Record<string, number> = {};
    const statuses = { asyncLaunched: 0, unknown: 0, noResult: 0, failed: 0 };
    let completed = 0;
    for (const call of this.calls.values()) {
      launched[call.type] = (launched[call.type] ?? 0) + 1;
      if (call.state === "completed") completed += 1;
      else if (call.state === "async-launched") statuses.asyncLaunched += 1;
      else if (call.state === "unknown") statuses.unknown += 1;
      else if (call.state === "pending") statuses.noResult += 1;
      else statuses.failed += 1;
    }
    return { launched, completed, statuses, backgroundTasksLeft: this.backgroundTasksLeft, launchedAfterConclusion: this.launchedAfterConclusion,
      concludedAlongsideLaunch: this.acceptedWith("alongside"),
      concludedUnverified: this.acceptedWith("unverified") + this.acceptedWith("unseen"),
      runs: [...this.runs] };
  }

  /**
   * まとめと専門レビュワーの応答の組。message.id の無い応答があれば unverified にする。
   * 理由: 組を確かめられないまとめを、別の応答のものとして通さないため（失敗の側に倒す）
   */
  private pairing(toolUseId: string): "alongside" | "separate" | "unverified" | "unseen" {
    const responseId = this.conclusionResponses.get(toolUseId);
    if (responseId === undefined) return "unseen";
    if (responseId === null || this.launchWithoutResponseId) return "unverified";
    return this.launchResponses.has(responseId) ? "alongside" : "separate";
  }

  private acceptedWith(pairing: ReturnType<SpecialistLedger["pairing"]>): number {
    return [...this.accepted].filter((id) => this.pairing(id) === pairing).length;
  }

  private typesWithoutResult(): number {
    const types = new Set([...this.calls.values()].map((call) => call.type));
    const done = new Set([...this.calls.values()].filter((call) => call.state === "completed").map((call) => call.type));
    return [...types].filter((type) => !done.has(type)).length;
  }
}

const STRUCTURED_OUTPUT = "StructuredOutput";

function specialistType(value: unknown): string {
  const type = String(value);
  return type.startsWith(`${REVIEWER_PLUGIN_NAME}:`) ? type.slice(REVIEWER_PLUGIN_NAME.length + 1) : type;
}
