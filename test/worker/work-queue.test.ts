import { describe, expect, it } from "bun:test";
import { WorkQueue } from "../../src/worker/work-queue";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("WorkQueue", () => {
  it("同じスレッドの仕事は、前の仕事が終わるまで始めない", async () => {
    const queue = new WorkQueue(3);
    const first = deferred();
    const started: string[] = [];

    const a = queue.run("thread-1", async () => { started.push("a"); await first.promise; });
    const b = queue.run("thread-1", async () => { started.push("b"); });
    await tick();
    expect(started).toEqual(["a"]);

    first.resolve();
    await Promise.all([a, b]);
    expect(started).toEqual(["a", "b"]);
  });

  it("別々のスレッドの仕事は並行に進む", async () => {
    const queue = new WorkQueue(3);
    const block = deferred();
    const started: string[] = [];

    const a = queue.run("thread-1", async () => { started.push("a"); await block.promise; });
    const b = queue.run("thread-2", async () => { started.push("b"); await block.promise; });
    await tick();

    expect(started).toEqual(["a", "b"]);
    block.resolve();
    await Promise.all([a, b]);
  });

  it("同時に動く仕事の数は上限を超えない", async () => {
    const queue = new WorkQueue(2);
    const block = deferred();
    const started: string[] = [];

    const runs = ["1", "2", "3"].map((id) => queue.run(`thread-${id}`, async () => { started.push(id); await block.promise; }));
    await tick();
    expect(started).toEqual(["1", "2"]);

    block.resolve();
    await Promise.all(runs);
    expect(started).toEqual(["1", "2", "3"]);
  });

  it("失敗した仕事があっても、同じスレッドの次の仕事は動く", async () => {
    const queue = new WorkQueue(1);

    const failed = queue.run("thread-1", async () => { throw new Error("boom"); });
    const next = queue.run("thread-1", async () => "ok");

    await expect(failed).rejects.toThrow("boom");
    expect(await next).toBe("ok");
  });

  it("前のスレッドを待っている仕事は、上限の枠を使わない", async () => {
    const queue = new WorkQueue(2);
    const block = deferred();
    const started: string[] = [];

    const a = queue.run("thread-1", async () => { started.push("a"); await block.promise; });
    const b = queue.run("thread-1", async () => { started.push("b"); });
    const c = queue.run("thread-2", async () => { started.push("c"); });
    await tick();

    expect(started).toEqual(["a", "c"]);
    block.resolve();
    await Promise.all([a, b, c]);
  });

  it("動いている仕事がすべて終わると、idle が解決する", async () => {
    const queue = new WorkQueue(2);
    let finish: () => void = () => {};
    const running = queue.run("a", () => new Promise<void>((resolve) => (finish = resolve)));
    let idle = false;
    const waiting = queue.idle().then(() => (idle = true));

    await new Promise((resolve) => setTimeout(resolve, 1));
    expect(idle).toBe(false);
    finish();
    await running;
    await waiting;

    expect(idle).toBe(true);
  });

  it("何も動いていなければ、idle はすぐに解決する", async () => {
    await new WorkQueue(1).idle();
  });

  it("仕事が動いているか待っているスレッドは busy で、終わると busy でなくなる", async () => {
    const queue = new WorkQueue(1);
    const block = deferred();

    const running = queue.run("thread-1", () => block.promise);
    const waiting = queue.run("thread-2", async () => {});
    await tick();

    expect(queue.isBusy("thread-1")).toBe(true);
    expect(queue.isBusy("thread-2")).toBe(true);
    expect(queue.isBusy("thread-3")).toBe(false);

    block.resolve();
    await Promise.all([running, waiting]);
    await tick();
    expect(queue.isBusy("thread-1")).toBe(false);
    expect(queue.isBusy("thread-2")).toBe(false);
  });
});
