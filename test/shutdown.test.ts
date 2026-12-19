import { describe, expect, it } from "bun:test";
import { stopWorkers, type ShutdownTimings } from "../src/shutdown";

const TIMINGS: ShutdownTimings = { drainMs: 30, abortMs: 30 };

function setup(drain: Promise<void>, onAbort: () => void = () => {}) {
  const steps: string[] = [];
  const run = () =>
    stopWorkers(
      {
        drain,
        abortWorkers: () => {
          steps.push("abort");
          onAbort();
        },
        stopChildren: async () => void steps.push("stop-children"),
      },
      TIMINGS,
    );
  return { steps, run };
}

describe("stopWorkers", () => {
  it("動いている担当が猶予のうちに終われば、中断せずに子のプロセスを片付けて終わる", async () => {
    const { steps, run } = setup(Promise.resolve());

    const result = await run();

    expect(result).toBe("drained");
    expect(steps).toEqual(["stop-children"]);
  });

  it("猶予のうちに終わらない担当は中断し、中断に応じて終われば、子のプロセスを片付けて終わる", async () => {
    let finish: () => void = () => {};
    const drain = new Promise<void>((resolve) => (finish = resolve));
    const { steps, run } = setup(drain, () => finish());

    const result = await run();

    expect(result).toBe("aborted");
    expect(steps).toEqual(["abort", "stop-children"]);
  });

  it("中断に応じない担当がいても、猶予と中断のあとの待ちを足した上限の時間で、子のプロセスを片付けて終わる", async () => {
    const { steps, run } = setup(new Promise<void>(() => {}));
    const startedAt = performance.now();

    const result = await run();

    const elapsed = performance.now() - startedAt;
    expect(result).toBe("forced");
    expect(steps).toEqual(["abort", "stop-children"]);
    expect(elapsed).toBeGreaterThanOrEqual(TIMINGS.drainMs + TIMINGS.abortMs - 5);
    expect(elapsed).toBeLessThan(TIMINGS.drainMs + TIMINGS.abortMs + 200);
  });

  it("子のプロセスを片付けられなくても、投げずに終わる", async () => {
    const result = await stopWorkers(
      {
        drain: Promise.resolve(),
        abortWorkers: () => {},
        stopChildren: async () => {
          throw new Error("/proc を読めません");
        },
      },
      TIMINGS,
    );

    expect(result).toBe("drained");
  });
});
