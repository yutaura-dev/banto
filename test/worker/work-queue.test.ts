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

  describe("待つあいだ枠を返す（releaseWhile）", () => {
    it("承認を待つあいだは枠を返し、別のスレッドの仕事が先に動ける", async () => {
      const queue = new WorkQueue(1);
      const answer = deferred();
      const started: string[] = [];

      const a = queue.run("thread-1", async () => {
        started.push("a");
        await queue.releaseWhile("thread-1", answer.promise);
        started.push("a-continued");
      });
      const b = queue.run("thread-2", async () => { started.push("b"); });
      await b;

      expect(started).toEqual(["a", "b"]);
      expect(queue.slotsInUse).toBe(0);
      answer.resolve();
      await a;
      expect(started).toEqual(["a", "b", "a-continued"]);
      expect(queue.slotsInUse).toBe(0);
    });

    it("答えが出ても枠が空いていなければ、空くまで続きを待つ", async () => {
      const queue = new WorkQueue(1);
      const answer = deferred();
      const blockB = deferred();
      const started: string[] = [];

      const a = queue.run("thread-1", async () => {
        await queue.releaseWhile("thread-1", answer.promise);
        started.push("a-continued");
      });
      await tick();
      const b = queue.run("thread-2", async () => { started.push("b"); await blockB.promise; });
      await tick();
      answer.resolve();
      await tick();

      expect(started).toEqual(["b"]);
      expect(queue.slotsInUse).toBe(1);
      blockB.resolve();
      await Promise.all([a, b]);
      expect(started).toEqual(["b", "a-continued"]);
      expect(queue.slotsInUse).toBe(0);
    });

    it("答えを待っていた仕事は、新しく枠を待つ仕事より先に枠を取り直す", async () => {
      const queue = new WorkQueue(1);
      const answer = deferred();
      const blockB = deferred();
      const started: string[] = [];

      const a = queue.run("thread-1", async () => {
        await queue.releaseWhile("thread-1", answer.promise);
        started.push("a-continued");
      });
      await tick();
      const b = queue.run("thread-2", async () => { started.push("b"); await blockB.promise; });
      const c = queue.run("thread-3", async () => { started.push("c"); });
      await tick();
      answer.resolve();
      await tick();
      blockB.resolve();
      await Promise.all([a, b, c]);

      expect(started).toEqual(["b", "a-continued", "c"]);
    });

    it("待っているあいだも、同じスレッドの次の仕事は始めない", async () => {
      const queue = new WorkQueue(3);
      const answer = deferred();
      const started: string[] = [];

      const a = queue.run("thread-1", async () => {
        await queue.releaseWhile("thread-1", answer.promise);
        started.push("a-continued");
      });
      const b = queue.run("thread-1", async () => { started.push("b"); });
      await tick();

      expect(started).toEqual([]);
      expect(queue.isBusy("thread-1")).toBe(true);
      answer.resolve();
      await Promise.all([a, b]);
      expect(started).toEqual(["a-continued", "b"]);
    });

    it("待ちが失敗で終わっても、枠を取り直してから失敗を返す", async () => {
      const queue = new WorkQueue(1);
      const inUse: number[] = [];

      const a = queue.run("thread-1", async () => {
        await queue.releaseWhile("thread-1", Promise.reject(new Error("aborted"))).catch(() => {});
        inUse.push(queue.slotsInUse);
      });
      await a;

      expect(inUse).toEqual([1]);
      expect(queue.slotsInUse).toBe(0);
    });

    it("同じ仕事の中で 2 つの待ちが重なっても、枠は一度だけ返して一度だけ取り直す", async () => {
      const queue = new WorkQueue(1);
      const first = deferred();
      const second = deferred();
      const inUse: number[] = [];

      const a = queue.run("thread-1", async () => {
        const one = queue.releaseWhile("thread-1", first.promise);
        const two = queue.releaseWhile("thread-1", second.promise);
        await tick();
        inUse.push(queue.slotsInUse);
        first.resolve();
        await one;
        second.resolve();
        await two;
        inUse.push(queue.slotsInUse);
      });
      await a;

      expect(inUse).toEqual([0, 1]);
      expect(queue.slotsInUse).toBe(0);
    });

    it("待ちが終わる前に仕事が終わっても、枠を二重に返さず、あとで取り直したままにもしない", async () => {
      const queue = new WorkQueue(1);
      const answer = deferred();
      let waiting: Promise<void> | undefined;

      await queue.run("thread-1", async () => {
        waiting = queue.releaseWhile("thread-1", answer.promise);
      });
      expect(queue.slotsInUse).toBe(0);
      answer.resolve();
      await waiting;
      await tick();

      expect(queue.slotsInUse).toBe(0);
      const started: string[] = [];
      await Promise.all(["2", "3"].map((id) => queue.run(`thread-${id}`, async () => void started.push(id))));
      expect(started).toEqual(["2", "3"]);
    });

    it("仕事の外から呼ばれたら、枠には触れずに待ちだけを返す", async () => {
      const queue = new WorkQueue(1);

      expect(await queue.releaseWhile("thread-1", Promise.resolve("ok"))).toBe("ok");
      expect(queue.slotsInUse).toBe(0);
    });

    it("止め始めたあとは、答えの出た仕事は枠の空きを待たずに続けて終われる", async () => {
      const queue = new WorkQueue(1);
      const answer = deferred();
      const blockB = deferred();
      const started: string[] = [];

      const a = queue.run("thread-1", async () => {
        await queue.releaseWhile("thread-1", answer.promise);
        started.push("a-continued");
      });
      await tick();
      const b = queue.run("thread-2", async () => { await blockB.promise; });
      await tick();
      const drained = queue.drain();
      answer.resolve();
      await a;

      expect(started).toEqual(["a-continued"]);
      blockB.resolve();
      await drained;
      expect(queue.slotsInUse).toBe(0);
    });

    it("枠の空きを待っているあいだに止め始めたら、待たずに続ける", async () => {
      const queue = new WorkQueue(1);
      const answer = deferred();
      const blockB = deferred();
      const started: string[] = [];

      const a = queue.run("thread-1", async () => {
        await queue.releaseWhile("thread-1", answer.promise);
        started.push("a-continued");
      });
      await tick();
      const b = queue.run("thread-2", async () => { await blockB.promise; });
      await tick();
      answer.resolve();
      await tick();
      expect(started).toEqual([]);

      const drained = queue.drain();
      await a;
      expect(started).toEqual(["a-continued"]);
      blockB.resolve();
      await Promise.all([b, drained]);
      expect(queue.slotsInUse).toBe(0);
    });

    it("止めるときに上限を超えて続けた分があっても、新しい仕事は上限を守って始める", async () => {
      const queue = new WorkQueue(1);
      const answer = deferred();
      const blockA = deferred();
      const blockB = deferred();
      const started: string[] = [];

      const a = queue.run("thread-1", async () => {
        await queue.releaseWhile("thread-1", answer.promise);
        await blockA.promise;
      });
      await tick();
      const b = queue.run("thread-2", async () => { await blockB.promise; });
      const c = queue.run("thread-3", async () => { started.push("c"); });
      await tick();
      void queue.drain();
      answer.resolve();
      await tick();
      expect(queue.slotsInUse).toBe(2);

      blockA.resolve();
      await a;
      expect(started).toEqual([]);
      blockB.resolve();
      await Promise.all([b, c]);
      expect(started).toEqual(["c"]);
      expect(queue.slotsInUse).toBe(0);
    });
  });
});
