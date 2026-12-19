import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FilePendingSwitchStore,
  formatNixosSwitchReport,
  NixosSwitchWatcher,
  parseUnitState,
  type PendingSwitch,
  type SwitchUnitState,
} from "../../src/main/nixos-switch-watcher";

const SHA = "c".repeat(40);
const INTERVAL_MS = 5_000;
const TIMEOUT_MS = 60_000;

const idle = (invocationId = ""): SwitchUnitState => ({ activeState: "inactive", result: "success", invocationId });
const running = (invocationId: string): SwitchUnitState => ({ activeState: "activating", result: "success", invocationId });
const succeeded = (invocationId: string): SwitchUnitState => ({ activeState: "inactive", result: "success", invocationId });
const failed = (invocationId: string): SwitchUnitState => ({ activeState: "failed", result: "exit-code", invocationId });

class MemoryStore {
  saved: PendingSwitch[][] = [];
  constructor(private initial: PendingSwitch[] = []) {}
  async load() {
    return this.initial;
  }
  async save(list: readonly PendingSwitch[]) {
    this.saved.push([...list]);
  }
  get last() {
    return this.saved.at(-1);
  }
}

type SetupOptions = { states: SwitchUnitState[]; store?: MemoryStore; journal?: string | Error; startedAt?: number };

function setup({ states, store = new MemoryStore(), journal = "", startedAt = 0 }: SetupOptions) {
  let now = startedAt;
  const pushed: string[] = [];
  const failures: { sha: string; log: string }[] = [];
  const started: string[] = [];
  const journalAsked: { sha: string; invocationId: string }[] = [];
  const queue = [...states];
  const watcher = new NixosSwitchWatcher({
    unit: {
      // 最後の 1 つは使い切らずに返し続ける。見張りが何度見ても同じ様子が続く形にするため
      state: async () => (queue.length > 1 ? (queue.shift() as SwitchUnitState) : (queue[0] as SwitchUnitState)),
      start: async (sha) => void started.push(sha),
      journalTail: async (sha, invocationId) => {
        journalAsked.push({ sha, invocationId });
        if (journal instanceof Error) throw journal;
        return journal;
      },
    },
    store,
    push: (text) => pushed.push(text),
    reportFailure: async (sha, log) => void failures.push({ sha, log }),
    redact: (text) => text.replaceAll("s3cret-value", "[伏せました]"),
    clock: {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    intervalMs: INTERVAL_MS,
    timeoutMs: TIMEOUT_MS,
    log: () => {},
  });
  return { watcher, pushed, failures, started, store, journalAsked };
}

describe("NixosSwitchWatcher", () => {
  it("unit を始め、終わって成功していたら succeeded の知らせをチーフに渡す", async () => {
    const { watcher, pushed, started } = setup({ states: [idle(), running("inv-1"), running("inv-1"), succeeded("inv-1")] });

    const { done } = await watcher.start(SHA);
    await done;

    expect(started).toEqual([SHA]);
    expect(pushed).toEqual([formatNixosSwitchReport(SHA, "succeeded")]);
  });

  it("始める前の起動の記録と同じあいだは、前の起動の結果を今回の結果と取り違えない", async () => {
    const { watcher, pushed } = setup({ states: [failed("old"), failed("old"), running("new"), succeeded("new")] });

    const { done } = await watcher.start(SHA);
    await done;

    expect(pushed).toEqual([formatNixosSwitchReport(SHA, "succeeded")]);
  });

  it("失敗していたら、その起動の journal の末尾を伏せて会話の場に出し、failed の知らせをチーフに渡す", async () => {
    const { watcher, pushed, failures, journalAsked } = setup({
      states: [idle(), running("inv-1"), failed("inv-1")],
      journal: "error: builder failed\ntoken s3cret-value\n",
    });

    const { done } = await watcher.start(SHA);
    await done;

    expect(journalAsked).toEqual([{ sha: SHA, invocationId: "inv-1" }]);
    expect(failures).toEqual([{ sha: SHA, log: "error: builder failed\ntoken [伏せました]\n" }]);
    expect(pushed).toEqual([formatNixosSwitchReport(SHA, "failed")]);
  });

  it("journal を読めなくても、読めなかったことを会話の場に出し、failed の知らせをチーフに渡す", async () => {
    const { watcher, pushed, failures } = setup({ states: [idle(), failed("inv-1")], journal: new Error("No journal files were found") });

    const { done } = await watcher.start(SHA);
    await done;

    expect(failures[0]?.log).toContain("No journal files were found");
    expect(pushed).toEqual([formatNixosSwitchReport(SHA, "failed")]);
  });

  it("動いているのを見たあとに unit が片付けられて起動の記録が消えたら、成功として扱う", async () => {
    // 失敗した unit は片付けられずに残るので、記録が消えたのは成功して片付けられたときだけ
    const { watcher, pushed } = setup({ states: [idle(), running("inv-1"), idle()] });

    const { done } = await watcher.start(SHA);
    await done;

    expect(pushed).toEqual([formatNixosSwitchReport(SHA, "succeeded")]);
  });

  it("期限までに終わらなければ、timed-out の知らせをチーフに渡して見張りをやめる", async () => {
    const { watcher, pushed } = setup({ states: [idle(), running("inv-1")] });

    const { done } = await watcher.start(SHA);
    await done;

    expect(pushed).toEqual([formatNixosSwitchReport(SHA, "timed-out")]);
  });

  it("見張っているあいだだけ isWatching が true になる", async () => {
    let wake = () => {};
    const watcher = new NixosSwitchWatcher({
      unit: { state: async () => running("inv-1"), start: async () => {}, journalTail: async () => "" },
      store: new MemoryStore(),
      push: () => {},
      reportFailure: async () => {},
      redact: (text) => text,
      clock: { now: () => 0, sleep: () => new Promise<void>((resolve) => (wake = resolve)) },
      intervalMs: INTERVAL_MS,
      timeoutMs: TIMEOUT_MS,
      log: () => {},
    });

    const { done } = await watcher.start(SHA);
    const duringWatch = watcher.isWatching(SHA);
    watcher.stop();
    wake();
    await done;

    expect(duringWatch).toBe(true);
  });

  it("終わったら isWatching が false に戻る", async () => {
    const { watcher } = setup({ states: [idle(), succeeded("inv-1")] });

    const { done } = await watcher.start(SHA);
    await done;

    expect(watcher.isWatching(SHA)).toBe(false);
  });

  it("見張りの途中を記録に残し、終わったら記録から消す", async () => {
    const { watcher, store } = setup({ states: [idle(), running("inv-1"), succeeded("inv-1")] });

    const { done } = await watcher.start(SHA);
    await done;

    expect(store.saved[0]).toEqual([{ sha: SHA, before: "", startedAt: 0 }]);
    expect(store.saved).toContainEqual([{ sha: SHA, before: "", seen: "inv-1", startedAt: 0 }]);
    expect(store.last).toEqual([]);
  });

  it("unit を始められなければ、記録から消して理由を投げる", async () => {
    const store = new MemoryStore();
    const watcher = new NixosSwitchWatcher({
      unit: {
        state: async () => idle(),
        start: async () => {
          throw new Error("Access denied");
        },
        journalTail: async () => "",
      },
      store,
      push: () => {},
      reportFailure: async () => {},
      redact: (text) => text,
      clock: { now: () => 0, sleep: async () => {} },
      intervalMs: INTERVAL_MS,
      timeoutMs: TIMEOUT_MS,
      log: () => {},
    });

    await expect(watcher.start(SHA)).rejects.toThrow("Access denied");
    expect(store.last).toEqual([]);
    expect(watcher.isWatching(SHA)).toBe(false);
  });

  it("banto が立ち上がり直したら、記録に残っていた switch の見張りを続ける", async () => {
    const store = new MemoryStore([{ sha: SHA, before: "old", seen: "inv-1", startedAt: 0 }]);
    const { watcher, pushed, started } = setup({ states: [failed("inv-1")], store });

    await Promise.all(await watcher.resume());

    expect(started).toEqual([]);
    expect(pushed).toEqual([formatNixosSwitchReport(SHA, "failed")]);
  });

  it("止めたら、見張りを続けず知らせも渡さない", async () => {
    const { watcher, pushed } = setup({ states: [idle(), running("inv-1")] });

    const { done } = await watcher.start(SHA);
    watcher.stop();
    await done;

    expect(pushed).toEqual([]);
  });
});

describe("formatNixosSwitchReport", () => {
  it("sha と結果を属性に持つ囲みにする", () => {
    expect(formatNixosSwitchReport(SHA, "succeeded")).toBe(`<nixos-switch-report sha="${SHA}" outcome="succeeded" />`);
  });
});

describe("FilePendingSwitchStore", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "banto-nixos-switch-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("ファイルが無ければ、見張りの途中は無い", async () => {
    expect(await new FilePendingSwitchStore(join(dir, "pending.json")).load()).toEqual([]);
  });

  it("残した見張りの途中を、読み直せる", async () => {
    const path = join(dir, "state", "pending.json");
    const pending = [{ sha: SHA, before: "", seen: "inv-1", startedAt: 42 }];

    await new FilePendingSwitchStore(path).save(pending);

    expect(await new FilePendingSwitchStore(path).load()).toEqual(pending);
  });

  it("形の合わない記録は読み飛ばす", async () => {
    const path = join(dir, "pending.json");
    await Bun.write(path, JSON.stringify([{ sha: "not-a-sha", before: "", startedAt: 0 }, { sha: SHA, before: "", startedAt: 1 }]));

    expect(await new FilePendingSwitchStore(path).load()).toEqual([{ sha: SHA, before: "", startedAt: 1 }]);
  });
});

describe("parseUnitState", () => {
  it("systemctl show の KEY=VALUE の行から、ActiveState と Result と InvocationID を読む", () => {
    const stdout = "Result=exit-code\nInvocationID=0123abcd\nActiveState=failed\n";

    expect(parseUnitState(stdout)).toEqual({ activeState: "failed", result: "exit-code", invocationId: "0123abcd" });
  });

  it("まだ一度も動いていない unit は、InvocationID が空になる", () => {
    expect(parseUnitState("ActiveState=inactive\nResult=success\nInvocationID=\n")).toEqual({ activeState: "inactive", result: "success", invocationId: "" });
  });
});
