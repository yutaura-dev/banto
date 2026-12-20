import { describe, expect, it } from "bun:test";
import { SpecialistLedger } from "../../src/worker/review-specialists";

const SECURITY = { subagent_type: "security-reviewer", description: "s", prompt: "x" };
const SRE = { subagent_type: "yutaura-toolkit:sre-reviewer", description: "s", prompt: "x" };
// 同梱の CLI（2.1.347）の同期の Agent が PostToolUse に渡す tool_response の形（偽の Messages API につないで確かめた）
const completed = (agentType: string, totalDurationMs = 1200, totalTokens = 3400) => ({ status: "completed", agentType, totalDurationMs, totalTokens, content: [{ type: "text", text: "指摘なし" }] });
const ASYNC = { status: "async_launched", isAsync: true, agentId: "a-1", description: "s", prompt: "x" };

function quietLedger() {
  const warnings: unknown[] = [];
  return { ledger: new SpecialistLedger((...args: unknown[]) => void warnings.push(args)), warnings };
}

describe("SpecialistLedger", () => {
  it("専門レビュワーを 1 つも起動していなければ、まとめてよいとしない", () => {
    const { ledger } = quietLedger();

    expect(ledger.canConclude()).toBe(false);
    expect(ledger.unfinished()).toContain("起動 0 回");
  });

  it("起動したすべての種類に completed の結果があり、別の応答のまとめを受け付けていれば、まとめが通る", () => {
    const { ledger } = quietLedger();
    ledger.observeAssistantMessage("msg_1", [
      { type: "tool_use", id: "t1", name: "Agent", input: SECURITY },
      { type: "tool_use", id: "t2", name: "Agent", input: SRE },
    ]);
    ledger.launch("t1", SECURITY);
    ledger.launch("t2", SRE);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.finish("t2", completed("sre-reviewer"));
    ledger.observeAssistantMessage("msg_2", [{ type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} }]);
    ledger.conclude("so-1");

    expect(ledger.canConclude()).toBe(true);
    expect(ledger.unfinished()).toBeUndefined();
  });

  it("結果がまだ来ていない呼び出しがあれば、ほかの種類がそろっていても、まとめてよいとしない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.launch("t2", SRE);

    expect(ledger.canConclude()).toBe(false);
    expect(ledger.unfinished()).toContain("結果が来ていない 1");
  });

  it("失敗した呼び出しは、同じ種類のやり直しが completed で返れば救われる", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.fail("t1");
    ledger.launch("t2", SECURITY);
    ledger.finish("t2", completed("security-reviewer"));

    expect(ledger.canConclude()).toBe(true);
    expect(ledger.report().statuses.failed).toBe(1);
  });

  it("失敗したままやり直していない種類があれば、まとめてよいとしない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.launch("t2", SRE);
    ledger.fail("t2");

    expect(ledger.canConclude()).toBe(false);
    expect(ledger.unfinished()).toContain("結果の無い種類 1");
  });

  it("async_launched を一度でも見たら、同じ種類のやり直しが completed で返っても、まとめてよいとしない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", ASYNC);
    ledger.launch("t2", SECURITY);
    ledger.finish("t2", completed("security-reviewer"));

    expect(ledger.canConclude()).toBe(false);
    expect(ledger.unfinished()).toContain("async_launched 1");
  });

  it("見たことのない status は completed と数えず、その値を warn に出す", () => {
    const { ledger, warnings } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", { status: "remote_launched" });

    expect(ledger.canConclude()).toBe(false);
    expect(ledger.report().statuses.unknown).toBe(1);
    expect(JSON.stringify(warnings)).toContain("remote_launched");
  });

  it("起動を記録していない ID の結果は数えない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t9", completed("security-reviewer"));

    expect(ledger.canConclude()).toBe(false);
  });

  it("背景の仕事が残っていれば、結果がそろっていても、まとめが通らない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.backgroundTasksLeftAtResult(2);

    expect(ledger.unfinished()).toContain("残った背景の仕事 2");
  });

  it("失敗の文は、原因を言い切らず、数だけを書く", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.launch("t2", SECURITY);
    ledger.launch("t3", SRE);
    ledger.finish("t1", completed("security-reviewer"));

    expect(ledger.unfinished()).toBe(
      "専門レビュワーの結果がそろわないまま、レビュー役が結果を返しました（起動 3 回・2 種類、completed 1、結果の無い種類 1、async_launched 0、見たことのない status 0、結果が来ていない 2、失敗 0、残った背景の仕事 0、受け付けたまとめ 0、まとめのあとの起動 0、頼んだのと同じメッセージのまとめ 0、組を確かめられないまとめ 0、まとめを断った回数 0）",
    );
  });

  it("記録には、起動した種類と数、status ごとの数、残った背景の仕事、専門レビュワーごとの時間と使用量を載せる", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.launch("t2", SRE);
    ledger.launch("t3", SRE);
    ledger.finish("t1", completed("security-reviewer", 1000, 2000));
    ledger.fail("t2");
    ledger.finish("t3", completed("sre-reviewer", 3000, 4000));
    ledger.backgroundTasksLeftAtResult(0);

    expect(ledger.report()).toEqual({
      launched: { "security-reviewer": 1, "sre-reviewer": 2 },
      completed: 2,
      statuses: { asyncLaunched: 0, unknown: 0, noResult: 0, failed: 1 },
      backgroundTasksLeft: 0,
      launchedAfterConclusion: 0,
      concludedAlongsideLaunch: 0,
      concludedUnverified: 0,
      concluded: 0,
      refusals: 0,
      runs: [
        { type: "security-reviewer", durationMs: 1000, tokens: 2000 },
        { type: "sre-reviewer", durationMs: 3000, tokens: 4000 },
      ],
    });
  });

  it("まとめを受け付けたあとに起動した専門レビュワーがあれば、結果がそろっていても、まとめが通らない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.conclude("so-1");
    ledger.launch("t2", SRE);
    ledger.finish("t2", completed("sre-reviewer"));

    expect(ledger.canLaunch()).toBe(false);
    expect(ledger.unfinished()).toContain("まとめのあとの起動 1");
    expect(ledger.report().launchedAfterConclusion).toBe(1);
  });

  it("まとめを受け付ける前は、専門レビュワーを起動できる", () => {
    const { ledger } = quietLedger();

    expect(ledger.canLaunch()).toBe(true);
  });

  it("専門レビュワーを頼んだのと同じメッセージに書かれたまとめを受け付けたら、結果がそろっていても、まとめが通らない", () => {
    const { ledger } = quietLedger();
    ledger.observeAssistantMessage("msg_1", [
      { type: "tool_use", id: "t1", name: "Agent", input: SECURITY },
      { type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} },
    ]);
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.conclude("so-1");

    expect(ledger.unfinished()).toContain("頼んだのと同じメッセージのまとめ 1");
    expect(ledger.report().concludedAlongsideLaunch).toBe(1);
  });

  it("専門レビュワーを頼んだのと同じメッセージに書かれたまとめは、受け付けてよいとしない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.observeAssistantMessage("msg_2", [
      { type: "tool_use", id: "t2", name: "Agent", input: SRE },
      { type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} },
    ]);

    expect(ledger.canConclude("so-1")).toBe(false);
  });

  it("結果を受け取ったあとの別のメッセージに書かれたまとめは、受け付けてよい", () => {
    const { ledger } = quietLedger();
    ledger.observeAssistantMessage("msg_1", [{ type: "tool_use", id: "t1", name: "Agent", input: SECURITY }]);
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.observeAssistantMessage("msg_2", [{ type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} }]);
    ledger.conclude("so-1");

    expect(ledger.canConclude("so-1")).toBe(true);
    expect(ledger.unfinished()).toBeUndefined();
  });

  it("CLI が 1 回の応答を、ブロックごとに別のメッセージ（同じ message.id）で流しても、Agent と同じ応答のまとめを通さない", () => {
    const { ledger } = quietLedger();
    ledger.observeAssistantMessage("msg_1", [{ type: "text", text: "考えます" }]);
    ledger.observeAssistantMessage("msg_1", [{ type: "tool_use", id: "t1", name: "Agent", input: SECURITY }]);
    ledger.launch("t1", SECURITY);
    ledger.observeAssistantMessage("msg_1", [{ type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} }]);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.conclude("so-1");

    expect(ledger.canConclude("so-1")).toBe(false);
    expect(ledger.unfinished()).toContain("頼んだのと同じメッセージのまとめ 1");
  });

  it("まとめが先に流れ、同じ応答の Agent があとから流れても、同じ応答のまとめとみなす", () => {
    const { ledger } = quietLedger();
    ledger.observeAssistantMessage("msg_1", [{ type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} }]);
    ledger.observeAssistantMessage("msg_1", [{ type: "tool_use", id: "t1", name: "Agent", input: SECURITY }]);
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.conclude("so-1");

    expect(ledger.report().concludedAlongsideLaunch).toBe(1);
  });

  it("message.id の無いメッセージに書かれたまとめは、組を確かめられないので通さない", () => {
    const { ledger } = quietLedger();
    ledger.observeAssistantMessage("msg_1", [{ type: "tool_use", id: "t1", name: "Agent", input: SECURITY }]);
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.observeAssistantMessage(undefined, [{ type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} }]);

    expect(ledger.canConclude("so-1")).toBe(false);
    ledger.conclude("so-1");
    expect(ledger.unfinished()).toContain("組を確かめられないまとめ 1");
  });

  it("message.id の無いメッセージで専門レビュワーを頼んでいたら、まとめの組を確かめられないので通さない", () => {
    const { ledger } = quietLedger();
    ledger.observeAssistantMessage(undefined, [{ type: "tool_use", id: "t1", name: "Agent", input: SECURITY }]);
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.observeAssistantMessage("msg_2", [{ type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} }]);
    ledger.conclude("so-1");

    expect(ledger.unfinished()).toContain("組を確かめられないまとめ 1");
  });

  it("受け付けたまとめが流れの中に見えていなければ、組を確かめられないので通さない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.conclude("so-1");

    expect(ledger.report().concludedUnverified).toBe(1);
  });

  it("見たことのない status を一度でも見たら、同じ種類の completed があっても、まとめてよいとしない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", { status: "remote_launched" });
    ledger.launch("t2", SECURITY);
    ledger.finish("t2", completed("security-reviewer"));

    expect(ledger.canConclude()).toBe(false);
  });

  it("受け付けたまとめが 1 つも無ければ、結果がそろっていても、まとめが通らない", () => {
    const { ledger } = quietLedger();
    ledger.observeAssistantMessage("msg_1", [{ type: "tool_use", id: "t1", name: "Agent", input: SECURITY }]);
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));

    expect(ledger.unfinished()).toContain("受け付けたまとめ 0");
  });

  it("起動を許した専門レビュワーが流れの中に見えていなければ、まとめの組を確かめられないので通さない", () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", completed("security-reviewer"));
    ledger.observeAssistantMessage("msg_2", [{ type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} }]);

    expect(ledger.canConclude("so-1")).toBe(false);
    ledger.conclude("so-1");
    expect(ledger.report().concludedUnverified).toBe(1);
  });

  it("まとめを断る理由は、状態ごとに分ける", () => {
    const { ledger } = quietLedger();
    expect(ledger.refusalReason("so-0")).toContain("まだ 1 つも頼んでいません");

    ledger.observeAssistantMessage("msg_1", [
      { type: "tool_use", id: "t1", name: "Agent", input: SECURITY },
      { type: "tool_use", id: "so-1", name: "StructuredOutput", input: {} },
    ]);
    ledger.launch("t1", SECURITY);
    expect(ledger.refusalReason("so-1")).toContain("結果を待っている");

    ledger.fail("t1");
    expect(ledger.refusalReason("so-1")).toContain("もう一度頼んで");

    ledger.observeAssistantMessage("msg_2", [{ type: "tool_use", id: "t2", name: "Agent", input: SECURITY }]);
    ledger.launch("t2", SECURITY);
    ledger.finish("t2", completed("security-reviewer"));
    expect(ledger.refusalReason("so-1")).toContain("別の応答で呼び直して");

    ledger.observeAssistantMessage("msg_3", [{ type: "tool_use", id: "so-2", name: "StructuredOutput", input: {} }]);
    expect(ledger.refusalReason("so-2")).toBeUndefined();
  });

  it("async_launched を見たら、その場で打ち切りを知らせる", async () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", ASYNC);

    expect(await ledger.gaveUp).toContain("async_launched");
  });

  it("見たことのない status を見たら、その場で打ち切りを知らせる", async () => {
    const { ledger } = quietLedger();
    ledger.launch("t1", SECURITY);
    ledger.finish("t1", { status: "remote_launched" });

    expect(await ledger.gaveUp).toContain("見たことのない status");
  });

  it("同じ理由で、専門レビュワーの進みが無いまま 3 回続けて断ったら、打ち切りを知らせる", async () => {
    const { ledger } = quietLedger();
    const reason = ledger.refusalReason("so-1") ?? "";
    ledger.refuse(reason);
    ledger.refuse(reason);
    let given = false;
    void ledger.gaveUp.then(() => {
      given = true;
    });
    await Promise.resolve();
    expect(given).toBe(false);

    ledger.refuse(reason);

    expect(await ledger.gaveUp).toContain("3 回");
    expect(ledger.report().refusals).toBe(3);
  });

  it("断るあいだに専門レビュワーの結果が返っていれば、断った回数が 3 回を超えても打ち切らない", async () => {
    const { ledger } = quietLedger();
    let given = false;
    void ledger.gaveUp.then(() => {
      given = true;
    });
    for (const id of ["t1", "t2", "t3"]) {
      ledger.launch(id, SECURITY);
      ledger.refuse("結果を待っている専門レビュワーがあります");
      ledger.finish(id, completed("security-reviewer"));
    }
    ledger.refuse("結果を待っている専門レビュワーがあります");

    await Promise.resolve();
    expect(given).toBe(false);
    expect(ledger.report().refusals).toBe(4);
  });

  it("断る理由が変わったら、続けて断った回数を数え直す", async () => {
    const { ledger } = quietLedger();
    let given = false;
    void ledger.gaveUp.then(() => {
      given = true;
    });
    ledger.refuse("理由A");
    ledger.refuse("理由A");
    ledger.refuse("理由B");
    ledger.refuse("理由B");

    await Promise.resolve();
    expect(given).toBe(false);
  });
});
