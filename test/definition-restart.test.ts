import { describe, expect, it } from "bun:test";
import { RestartLatch, restartForChiefTools, restartForRecovery, watchUnreadableRecord, type RestartDeps, type UnreadableWatchDeps } from "../src/definition-restart";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function setup(overrides: Partial<RestartDeps> = {}) {
  const steps: string[] = [];
  const notices: string[] = [];
  const sleeps: number[] = [];
  const logs: { message: string; fields?: Record<string, unknown> }[] = [];
  let clock = 0;
  let stopping = false;
  const deps: RestartDeps = {
    idle: async () => void steps.push("idle"),
    deployRunning: async () => {
      steps.push("deploy-check");
      return false;
    },
    restart: async () => {
      steps.push("restart");
      stopping = true;
    },
    notify: async (text) => void notices.push(text),
    stopping: () => stopping,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    latch: new RestartLatch(),
    log: (message, fields) => void logs.push({ message, ...(fields === undefined ? {} : { fields }) }),
    initialDelayMs: 1_000,
    maxDelayMs: 5 * MINUTE,
    ...overrides,
  };
  return { deps, steps, notices, sleeps, logs, setStopping: (value: boolean) => void (stopping = value) };
}

describe("restartForChiefTools", () => {
  it("許した変更を効かせる処理が終わってから、デプロイ中でないのを確かめて立ち上げ直す", async () => {
    const { deps, steps, notices } = setup();

    expect(await restartForChiefTools(deps)).toBe("restarted");
    expect(steps).toEqual(["idle", "deploy-check", "restart"]);
    expect(notices).toEqual([]);
  });

  it("デプロイ中なら、デプロイ中なので待つと一度だけ知らせ、終わったら立ち上げ直す", async () => {
    let checks = 0;
    const { deps, steps, notices } = setup({ deployRunning: async () => ++checks <= 3 });

    expect(await restartForChiefTools(deps)).toBe("restarted");
    expect(steps.filter((step) => step === "restart")).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("デプロイが動いている");
  });

  it("デプロイ中かを確かめられなければ、確かめられないので待つと、デプロイ中とは別の文で知らせる", async () => {
    let checks = 0;
    const { deps, notices } = setup({
      deployRunning: async () => {
        if (++checks <= 2) throw new Error("systemctl failed");
        return false;
      },
    });

    expect(await restartForChiefTools(deps)).toBe("restarted");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("確かめられない");
  });

  it("立ち上げ直しが初めて失敗したときだけ、エラーと手で立ち上げ直すコマンドを知らせ、頼み直す", async () => {
    let calls = 0;
    const { deps, notices, logs, setStopping } = setup({
      restart: async () => {
        if (++calls <= 3) throw new Error("unit <not> found");
        setStopping(true);
      },
    });

    expect(await restartForChiefTools(deps)).toBe("restarted");
    expect(calls).toBe(4);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("unit not found");
    expect(notices[0]).toContain("systemctl --user restart banto.service");
    expect(logs.filter((log) => log.message.includes("failed"))).toHaveLength(3);
  });
});

describe("立ち上げ直しの印", () => {
  it("ほかの経路がもう立ち上げ直しを頼んでいれば、二重に頼まない", async () => {
    const latch = new RestartLatch();
    latch.request(0);
    const { deps, steps } = setup({ latch });

    expect(await restartForChiefTools(deps)).toBe("already");
    expect(steps).not.toContain("restart");
  });

  it("デプロイ中かを確かめているあいだにほかの経路が頼んだら、二重に頼まない", async () => {
    const latch = new RestartLatch();
    const { deps, steps } = setup({
      latch,
      deployRunning: async () => {
        latch.request(0);
        return false;
      },
    });

    expect(await restartForChiefTools(deps)).toBe("already");
    expect(steps).not.toContain("restart");
  });

  it("頼んだら、頼んだ時刻つきで印を立てる", async () => {
    const latch = new RestartLatch();
    const { deps } = setup({ latch, now: () => 42 });

    await restartForChiefTools(deps);

    expect(latch.requested).toBe(true);
    expect(latch.requestedAt).toBe(42);
  });

  it("頼んでから数分たっても止まり始めなければ、印を外して #main に知らせる", async () => {
    const latch = new RestartLatch();
    const { deps, notices } = setup({ latch, restart: async () => {} });

    expect(await restartForRecovery(deps)).toBe("stuck");
    expect(latch.requested).toBe(false);
    expect(notices[0]).toContain("止まり始めません");
    expect(notices[0]).toContain("systemctl --user restart banto.service");
  });
});

describe("restartForRecovery", () => {
  it("デプロイ中なら一度だけ知らせて待ち、終わったら立ち上げ直す。間隔は倍々で上限まで", async () => {
    let checks = 0;
    const { deps, steps, notices, sleeps } = setup({ deployRunning: async () => ++checks <= 10 });

    expect(await restartForRecovery(deps)).toBe("restarted");
    expect(steps.filter((step) => step === "restart")).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(sleeps.slice(0, 3)).toEqual([1_000, 2_000, 4_000]);
    expect(Math.max(...sleeps)).toBe(5 * MINUTE);
  });

  it("待っているあいだは、待つ理由を添えて 1 時間ごとに要約を log に出す", async () => {
    let checks = 0;
    const { deps, logs } = setup({ deployRunning: async () => ++checks <= 30 });

    await restartForRecovery(deps);

    const summaries = logs.filter((log) => log.message.includes("still waiting"));
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    expect(summaries[0]?.fields).toMatchObject({ waitingFor: "deploy" });
  });

  it("2 時間を超えて待ったら、もう一度だけ手で立ち上げ直すよう知らせて、待つのをやめる", async () => {
    const { deps, steps, notices } = setup({ deployRunning: async () => true });

    expect(await restartForRecovery(deps)).toBe("gave-up");
    expect(steps).not.toContain("restart");
    expect(notices).toHaveLength(2);
    expect(notices[1]).toContain("手で立ち上げ直して");
  });

  it("止めている最中や、ほかの経路が頼んだあとは、立ち上げ直さない", async () => {
    const stopping = setup({ stopping: () => true });
    expect(await restartForRecovery(stopping.deps)).toBe("stopped");
    expect(stopping.steps).not.toContain("restart");

    const latch = new RestartLatch();
    latch.request(0);
    const requested = setup({ latch });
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
    now: () => 10 * HOUR,
    readLastRecovery: async () => undefined,
    writeLastRecovery: async (at) => void written.push(at),
    restartForRecovery: async () => void restarts++,
    notify: async (text) => void notices.push(text),
    log: () => {},
    initialDelayMs: 1_000,
    maxDelayMs: 5 * MINUTE,
    ...overrides,
  };
  return { deps, notices, sleeps, written, restarts: () => restarts };
}

describe("watchUnreadableRecord", () => {
  it("読めるようになったら、時刻を残して回復の立ち上げ直しを始める", async () => {
    const { deps, sleeps, written, restarts } = watch(["unreadable", "unreadable", "corrupt"]);

    expect(await watchUnreadableRecord(deps)).toBe("restarted");
    expect(sleeps).toEqual([1_000, 2_000, 4_000]);
    expect(written).toEqual([10 * HOUR]);
    expect(restarts()).toBe(1);
  });

  it("印も記録も無くなったら、立ち上げ直さずに知らせて、読み直しを止める", async () => {
    const { deps, notices, restarts } = watch(["fresh"]);

    expect(await watchUnreadableRecord(deps)).toBe("fresh");
    expect(restarts()).toBe(0);
    expect(notices[0]).toContain("印も記録も無くなりました");
  });

  it("30 分以内に回復の立ち上げ直しをしていたら、立ち上げ直さずに、読めたり読めなかったりしていると知らせる", async () => {
    const { deps, notices, restarts } = watch(["ok"], { readLastRecovery: async () => 10 * HOUR - 10 * MINUTE });

    expect(await watchUnreadableRecord(deps)).toBe("flapping");
    expect(restarts()).toBe(0);
    expect(notices[0]).toContain("読めたり読めなかったり");
    expect(notices[0]).toContain("journalctl");
  });

  it("回復の時刻を残せなければ、投げずに、自動では立ち上げ直さないと知らせる", async () => {
    const { deps, notices, restarts } = watch(["ok"], {
      writeLastRecovery: async () => {
        throw new Error("EACCES");
      },
    });

    expect(await watchUnreadableRecord(deps)).toBe("unrecorded");
    expect(restarts()).toBe(0);
    expect(notices[0]).toContain("回復の時刻を残せない");
  });

  it("回復の時刻を置く場所が無ければ、読めたり読めなかったりとは別の文で、自動では立ち上げ直さないと知らせる", async () => {
    const { deps, notices, restarts } = watch(["ok"], { readLastRecovery: async () => "unavailable" });

    expect(await watchUnreadableRecord(deps)).toBe("unrecorded");
    expect(restarts()).toBe(0);
    expect(notices[0]).toContain("XDG_RUNTIME_DIR");
    expect(notices[0]).not.toContain("読めたり読めなかったり");
  });

  it("読み直しが投げても落ちず、読めないものとして読み直しを続ける", async () => {
    let calls = 0;
    const { deps, restarts } = watch([], {
      probe: async () => {
        if (++calls === 1) throw new Error("EIO");
        return "ok";
      },
    });

    expect(await watchUnreadableRecord(deps)).toBe("restarted");
    expect(restarts()).toBe(1);
  });

  it("回復の時刻が今より先なら、書き換えられた値として退け、立ち上げ直しを止めない", async () => {
    const { deps, restarts } = watch(["ok"], { readLastRecovery: async () => 10 * HOUR + 10 * MINUTE });

    expect(await watchUnreadableRecord(deps)).toBe("restarted");
    expect(restarts()).toBe(1);
  });

  it("止めている最中は、読み直しをやめる", async () => {
    const { deps, restarts } = watch(["ok"], { stopping: () => true });

    expect(await watchUnreadableRecord(deps)).toBe("stopped");
    expect(restarts()).toBe(0);
  });
});
