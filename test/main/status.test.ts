import { describe, expect, it } from "bun:test";
import { MainStatus, type StatusView } from "../../src/main/status";

type Write = { kind: "post" | "update"; view: StatusView } | { kind: "remove" };

function fakeSurface(options: { failRemove?: boolean } = {}) {
  const writes: Write[] = [];
  return {
    writes,
    surface: {
      post: async (view: StatusView) => {
        writes.push({ kind: "post", view });
        return {
          update: async (next: StatusView) => void writes.push({ kind: "update", view: next }),
          remove: async () => {
            if (options.failRemove) throw new Error("cannot delete");
            writes.push({ kind: "remove" });
          },
        };
      },
    },
  };
}

function fakeClock() {
  let now = 0;
  const waits: number[] = [];
  return {
    waits,
    advance: (ms: number) => void (now += ms),
    clock: {
      now: () => now,
      sleep: async (ms: number) => {
        waits.push(ms);
        now += ms;
      },
    },
  };
}

function setup(options: { failRemove?: boolean; minIntervalMs?: number } = {}) {
  const { surface, writes } = fakeSurface(options);
  const time = fakeClock();
  const errors: unknown[] = [];
  const status = new MainStatus({ surface, minIntervalMs: options.minIntervalMs ?? 0, clock: time.clock, onError: (error: unknown) => void errors.push(error) });
  return { status, writes, errors, time };
}

const toolUse = (id: string, name: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } });
const toolResult = (id: string, isError = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError }] } });
const RESULT = { type: "result", subtype: "success" };

describe("MainStatus", () => {
  it("チーフに入力を渡したら、考え中の表示を出す", async () => {
    const { status, writes } = setup();

    status.inputSent();
    await status.settled();

    expect(writes).toEqual([{ kind: "post", view: { title: "考え中…", tasks: [{ id: "now", title: "考え中…", status: "in_progress" }] } }]);
  });

  it("チーフが道具を使い始めたら、見出しをその道具にし、使った道具を並べる", async () => {
    const { status, writes } = setup();
    status.inputSent();

    status.observe(toolUse("t-1", "mcp__banto__delegate"));
    await status.settled();

    expect(writes.at(-1)).toEqual({
      kind: "update",
      view: { title: "担当に依頼 を実行中", tasks: [{ id: "t-1", title: "担当に依頼", status: "in_progress" }] },
    });
  });

  it("担当のスレッドを続ける道具は、担当に続きを頼んでいると見せる", async () => {
    const { status, writes } = setup();
    status.inputSent();

    status.observe(toolUse("t-1", "mcp__banto__continue"));
    await status.settled();

    expect(writes.at(-1)).toMatchObject({ view: { title: "担当に続きを依頼 を実行中" } });
  });

  it("道具の結果が返ったら、その道具を完了か失敗にし、考え中に戻す", async () => {
    const { status, writes } = setup();
    status.inputSent();
    status.observe(toolUse("t-1", "Read"));
    status.observe(toolResult("t-1", true));
    await status.settled();

    expect(writes.at(-1)).toEqual({
      kind: "update",
      view: {
        title: "考え中…",
        tasks: [
          { id: "t-1", title: "Read", status: "error" },
          { id: "now", title: "考え中…", status: "in_progress" },
        ],
      },
    });
  });

  it("道具がすべて終わって次を考えているあいだは、いまの様子を実行中のタスクとして末尾に足し、全体が完了に見えないようにする", async () => {
    const { status, writes } = setup();
    status.inputSent();
    status.observe(toolUse("t-1", "Read"));
    status.observe(toolResult("t-1"));
    await status.settled();

    expect(writes.at(-1)).toEqual({
      kind: "update",
      view: {
        title: "考え中…",
        tasks: [
          { id: "t-1", title: "Read", status: "complete" },
          { id: "now", title: "考え中…", status: "in_progress" },
        ],
      },
    });
  });

  it("主人の承認を待っているあいだも、実行中の道具が無ければ、待っていることを実行中のタスクとして足す", async () => {
    const { status, writes } = setup();
    status.inputSent();
    status.observe(toolUse("t-1", "Read"));
    status.observe(toolResult("t-1"));
    status.observe({ type: "system", subtype: "session_state_changed", state: "requires_action" });
    await status.settled();

    expect(writes.at(-1)).toMatchObject({
      kind: "update",
      view: { title: "主人の承認を待っています", tasks: [{ id: "t-1" }, { id: "now", title: "主人の承認を待っています", status: "in_progress" }] },
    });
  });

  it("チーフの番が終わったら、表示を消す", async () => {
    const { status, writes } = setup();
    status.inputSent();
    await status.settled();

    status.observe(RESULT);
    await status.settled();

    expect(writes.at(-1)).toEqual({ kind: "remove" });
  });

  it("表示を出し終える前に番が終わっても、出した表示を消す", async () => {
    const { status, writes } = setup();

    status.inputSent();
    status.observe(RESULT);
    await status.settled();

    expect(writes.map((write) => write.kind)).toEqual(["post", "remove"]);
  });

  it("消せなかったときは、完了の形に書き換えて、考え中のまま残さない", async () => {
    const { status, writes, errors } = setup({ failRemove: true });
    status.inputSent();
    status.observe(toolUse("t-1", "mcp__banto__post"));
    status.observe(toolResult("t-1"));
    status.observe(RESULT);
    await status.settled();

    expect(writes.at(-1)).toEqual({ kind: "update", view: { title: "終わりました", tasks: [{ id: "t-1", title: "#main に投稿", status: "complete" }] } });
    expect(errors).toHaveLength(1);
  });

  it("消せなかったときは、道具を使っていなくても、終わったことを完了のタスクとして出す（実行中のまま残さない）", async () => {
    const { status, writes } = setup({ failRemove: true });
    status.inputSent();
    status.observe(RESULT);
    await status.settled();

    expect(writes.at(-1)).toEqual({ kind: "update", view: { title: "終わりました", tasks: [{ id: "now", title: "終わりました", status: "complete" }] } });
  });

  it("道具を並べて使い、片方だけ終わったあいだは、いまの様子を足さない（実行中の道具が残っている）", async () => {
    const { status, writes } = setup();
    status.inputSent();
    status.observe({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t-1", name: "Read", input: {} }, { type: "tool_use", id: "t-2", name: "Grep", input: {} }] },
    });
    status.observe(toolResult("t-1"));
    await status.settled();

    expect(writes.at(-1)).toMatchObject({
      view: {
        tasks: [
          { id: "t-1", status: "complete" },
          { id: "t-2", status: "in_progress" },
        ],
      },
    });
    const last = writes.at(-1);
    expect(last?.kind === "update" ? last.view.tasks.map((task) => task.id) : []).toEqual(["t-1", "t-2"]);
  });

  it("並べて使った道具がすべて終わったら、いまの様子を 1 つだけ実行中として足す", async () => {
    const { status, writes } = setup();
    status.inputSent();
    status.observe({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t-1", name: "Read", input: {} }, { type: "tool_use", id: "t-2", name: "Grep", input: {} }] },
    });
    status.observe(toolResult("t-2"));
    status.observe(toolResult("t-1"));
    await status.settled();

    expect(writes.at(-1)).toEqual({
      kind: "update",
      view: {
        title: "考え中…",
        tasks: [
          { id: "t-1", title: "Read", status: "complete" },
          { id: "t-2", title: "Grep", status: "complete" },
          { id: "now", title: "考え中…", status: "in_progress" },
        ],
      },
    });
  });

  it("書き換えは、前の書き込みから間をあけ、そのあいだの変化は最新の 1 回にまとめる", async () => {
    const { status, writes, time } = setup({ minIntervalMs: 3000 });
    status.inputSent();
    await status.settled();
    time.advance(1000);

    status.observe(toolUse("t-1", "Read"));
    status.observe(toolUse("t-2", "Grep"));
    await status.settled();

    expect(time.waits).toEqual([2000]);
    expect(writes.filter((write) => write.kind === "update")).toHaveLength(1);
    expect(writes.at(-1)).toMatchObject({ kind: "update", view: { title: "Grep を実行中" } });
  });

  it("番が終わったあとにチーフが動き出したら、もう一度表示を出す", async () => {
    const { status, writes } = setup();
    status.inputSent();
    status.observe(RESULT);
    await status.settled();

    status.observe(toolUse("t-1", "Read"));
    await status.settled();

    expect(writes.map((write) => write.kind)).toEqual(["post", "remove", "post"]);
  });

  it("チーフのセッションが状態の知らせを出すときは、結果ではなく待ちに戻った知らせで消す", async () => {
    const { status, writes } = setup();
    status.inputSent();
    status.observe({ type: "system", subtype: "session_state_changed", state: "running" });
    status.observe(RESULT);
    await status.settled();
    expect(writes.map((write) => write.kind)).toEqual(["post"]);

    status.observe({ type: "system", subtype: "session_state_changed", state: "idle" });
    await status.settled();

    expect(writes.map((write) => write.kind)).toEqual(["post", "remove"]);
  });

  it("セッションが終わったら、表示を消す", async () => {
    const { status, writes } = setup();
    status.inputSent();

    status.ended();
    await status.settled();

    expect(writes.at(-1)).toEqual({ kind: "remove" });
  });

  it("並べる道具の数には上限があり、古いものから外す", async () => {
    const { status, writes } = setup();
    status.inputSent();
    for (let i = 0; i < 30; i++) status.observe(toolUse(`t-${i}`, "Read"));
    await status.settled();

    const last = writes.at(-1);
    const tasks = last?.kind === "update" ? last.view.tasks : [];
    expect(tasks).toHaveLength(20);
    expect(tasks.at(-1)?.id).toBe("t-29");
  });
});
