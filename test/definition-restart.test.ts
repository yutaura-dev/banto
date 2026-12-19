import { describe, expect, it } from "bun:test";
import { RestartLatch, restartForChiefTools, restartForRecovery, watchUnreadableRecord, type ChiefToolsRestartDeps, type RecoveryRestartDeps, type UnreadableWatchDeps } from "../src/definition-restart";

function setup(overrides: Partial<ChiefToolsRestartDeps> = {}) {
  const steps: string[] = [];
  const notices: string[] = [];
  const deps: ChiefToolsRestartDeps = {
    idle: async () => void steps.push("idle"),
    deployRunning: async () => {
      steps.push("deploy-check");
      return false;
    },
    restart: async () => void steps.push("restart"),
    notify: async (text) => void notices.push(text),
    ...overrides,
  };
  return { deps, steps, notices };
}

describe("restartForChiefTools", () => {
  it("許した変更を効かせる処理が終わってから、デプロイ中でないのを確かめて立ち上げ直す", async () => {
    const { deps, steps, notices } = setup();

    expect(await restartForChiefTools(deps)).toBe("restarted");
    expect(steps).toEqual(["idle", "deploy-check", "restart"]);
    expect(notices).toEqual([]);
  });

  it("デプロイ中なら立ち上げ直さず、立ち上げ直せば効くことを #main に知らせる", async () => {
    const { deps, steps, notices } = setup({ deployRunning: async () => true });

    expect(await restartForChiefTools(deps)).toBe("deploying");
    expect(steps).not.toContain("restart");
    expect(notices[0]).toContain("立ち上げ直せば効きます");
  });

  it("デプロイ中かを確かめられなければ、デプロイ中とみなして立ち上げ直さない", async () => {
    const { deps, steps } = setup({
      deployRunning: async () => {
        throw new Error("systemctl failed");
      },
    });

    expect(await restartForChiefTools(deps)).toBe("deploying");
    expect(steps).not.toContain("restart");
  });

  it("立ち上げ直しに失敗したら、#main に知らせる", async () => {
    const { deps, notices } = setup({
      restart: async () => {
        throw new Error("unit not found");
      },
    });

    expect(await restartForChiefTools(deps)).toBe("failed");
    expect(notices[0]).toContain("立ち上げ直せませんでした");
  });
});

describe("restartForChiefTools と立ち上げ直しの印", () => {
  it("ほかの経路がもう立ち上げ直しを頼んでいれば、二重に頼まない", async () => {
    const latch = new RestartLatch();
    latch.requested = true;
    const { deps, steps } = setup({ latch });

    expect(await restartForChiefTools(deps)).toBe("already");
    expect(steps).not.toContain("restart");
  });

  it("頼んだら印を立てる", async () => {
    const latch = new RestartLatch();
    const { deps } = setup({ latch });

    await restartForChiefTools(deps);

    expect(latch.requested).toBe(true);
  });
});

function recovery(overrides: Partial<RecoveryRestartDeps> = {}) {
  const steps: string[] = [];
  const notices: string[] = [];
  const sleeps: number[] = [];
  const deps: RecoveryRestartDeps = {
    idle: async () => void steps.push("idle"),
    deployRunning: async () => false,
    restart: async () => void steps.push("restart"),
    notify: async (text) => void notices.push(text),
    stopping: () => false,
    sleep: async (ms) => void sleeps.push(ms),
    latch: new RestartLatch(),
    log: () => {},
    initialDelayMs: 1_000,
    maxDelayMs: 5 * 60_000,
    ...overrides,
  };
  return { deps, steps, notices, sleeps };
}

describe("restartForRecovery", () => {
  it("デプロイ中なら一度だけ知らせて待ち、終わったら立ち上げ直す。間隔は倍々で上限まで", async () => {
    let checks = 0;
    const { deps, steps, notices, sleeps } = recovery({ deployRunning: async () => ++checks <= 10 });

    expect(await restartForRecovery(deps)).toBe("restarted");
    expect(steps.filter((step) => step === "restart")).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(sleeps.slice(0, 3)).toEqual([1_000, 2_000, 4_000]);
    expect(Math.max(...sleeps)).toBe(5 * 60_000);
  });

  it("立ち上げ直しに失敗したら、間を置いて頼み直す", async () => {
    let calls = 0;
    const { deps } = recovery({
      restart: async () => {
        if (++calls === 1) throw new Error("busy");
      },
    });

    expect(await restartForRecovery(deps)).toBe("restarted");
    expect(calls).toBe(2);
  });

  it("止めている最中や、ほかの経路が頼んだあとは、立ち上げ直さない", async () => {
    const stopping = recovery({ stopping: () => true });
    expect(await restartForRecovery(stopping.deps)).toBe("stopped");
    expect(stopping.steps).not.toContain("restart");

    const latch = new RestartLatch();
    latch.requested = true;
    const requested = recovery({ latch });
    expect(await restartForRecovery(requested.deps)).toBe("already");
    expect(requested.steps).not.toContain("restart");
  });
});

function watch(kinds: string[], overrides: Partial<UnreadableWatchDeps> = {}) {
  const notices: string[] = [];
  const sleeps: number[] = [];
  const written: number[] = [];
  let restarts = 0;
  const deps: UnreadableWatchDeps = {
    probe: async () => (kinds.shift() ?? "unreadable") as never,
    sleep: async (ms) => void sleeps.push(ms),
    stopping: () => false,
    now: () => 10 * 60 * 60_000,
    readLastRecovery: async () => undefined,
    writeLastRecovery: async (at) => void written.push(at),
    restartForRecovery: async () => void restarts++,
    notify: async (text) => void notices.push(text),
    log: () => {},
    initialDelayMs: 1_000,
    maxDelayMs: 5 * 60_000,
    ...overrides,
  };
  return { deps, notices, sleeps, written, restarts: () => restarts };
}

describe("watchUnreadableRecord", () => {
  it("読めるようになったら、時刻を残して回復の立ち上げ直しを始める", async () => {
    const { deps, sleeps, written, restarts } = watch(["unreadable", "unreadable", "corrupt"]);

    expect(await watchUnreadableRecord(deps)).toBe("restarted");
    expect(sleeps).toEqual([1_000, 2_000, 4_000]);
    expect(written).toEqual([10 * 60 * 60_000]);
    expect(restarts()).toBe(1);
  });

  it("印も記録も無くなったら、立ち上げ直さずに知らせて、読み直しを止める", async () => {
    const { deps, notices, restarts } = watch(["fresh"]);

    expect(await watchUnreadableRecord(deps)).toBe("fresh");
    expect(restarts()).toBe(0);
    expect(notices[0]).toContain("印も記録も無くなりました");
  });

  it("30 分以内に回復の立ち上げ直しをしていたら、立ち上げ直さずに、読めたり読めなかったりしていると知らせる", async () => {
    const { deps, notices, restarts } = watch(["ok"], { readLastRecovery: async () => 10 * 60 * 60_000 - 10 * 60_000 });

    expect(await watchUnreadableRecord(deps)).toBe("flapping");
    expect(restarts()).toBe(0);
    expect(notices[0]).toContain("読めたり読めなかったり");
    expect(notices[0]).toContain("journalctl");
  });

  it("止めている最中は、読み直しをやめる", async () => {
    const { deps, restarts } = watch(["ok"], { stopping: () => true });

    expect(await watchUnreadableRecord(deps)).toBe("stopped");
    expect(restarts()).toBe(0);
  });
});
