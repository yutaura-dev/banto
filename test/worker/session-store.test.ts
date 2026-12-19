import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSessionStore, sessionStoreCorruptionNotice } from "../../src/worker/session-store";

const SESSION = { sessionId: "session-1", cwd: "/worktrees/some-org/some-repo/session-1" };

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "banto-store-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("FileSessionStore", () => {
  it("ファイルが無ければ空の対応表から始まる", async () => {
    const store = await FileSessionStore.open(join(dir, "sessions.json"));

    expect(store.get("thread-1")).toBeUndefined();
  });

  it("保存した対応は、開き直しても残っている", async () => {
    const path = join(dir, "sessions.json");
    const first = await FileSessionStore.open(path);

    await first.set("thread-1", SESSION);
    const reopened = await FileSessionStore.open(path);

    expect(reopened.get("thread-1")).toEqual(SESSION);
  });

  describe("壊れたファイル", () => {
    const OPENED_AT = Date.parse("2026-12-19T01:02:03.456Z");

    it.each([
      ["JSON として読めない", "{not json"],
      ["対応表の形でない", "[1, 2]"],
    ])("%s ときは、中身を .corrupt-<時刻> に退避し、空の対応表で開いて知らせる", async (_label, content) => {
      const path = join(dir, "sessions.json");
      await writeFile(path, content);
      const reported: { backupPath: string }[] = [];

      const store = await FileSessionStore.open(path, { now: () => OPENED_AT, onCorrupt: (report) => reported.push(report) });

      const backupPath = `${path}.corrupt-2026-12-19T01-02-03-456Z`;
      expect(store.entries()).toEqual([]);
      expect(await readFile(backupPath, "utf8")).toBe(content);
      expect(await Bun.file(path).exists()).toBe(false);
      expect(reported).toEqual([expect.objectContaining({ backupPath })]);
    });

    it("チーフへの知らせは、決まった文に退避先のファイル名だけを載せ、ディレクトリや中身を載せない", () => {
      const notice = sessionStoreCorruptionNotice({ path: "/secret/dir/sessions.json", backupPath: "/secret/dir/sessions.json.corrupt-2026-12-19T01-02-03-456Z", error: new Error("{not json") });

      expect(notice).toContain("sessions.json.corrupt-2026-12-19T01-02-03-456Z");
      expect(notice).toContain("返信しても続きません");
      expect(notice).not.toContain("/secret/dir");
      expect(notice).not.toContain("{not json");
    });

    it("退避したあとに保存しても、退避した中身は上書きしない", async () => {
      const path = join(dir, "sessions.json");
      await writeFile(path, "{not json");
      const store = await FileSessionStore.open(path, { now: () => OPENED_AT, onCorrupt: () => {} });

      await store.set("thread-1", SESSION);

      expect(await readFile(`${path}.corrupt-2026-12-19T01-02-03-456Z`, "utf8")).toBe("{not json");
      expect((await FileSessionStore.open(path)).get("thread-1")).toEqual(SESSION);
    });
  });

  it("保存先のディレクトリが無ければ作る", async () => {
    const store = await FileSessionStore.open(join(dir, "nested", "sessions.json"));

    await store.set("thread-1", SESSION);

    expect((await FileSessionStore.open(join(dir, "nested", "sessions.json"))).get("thread-1")).toEqual(SESSION);
  });

  it("作業ディレクトリを持たない古い形式の対応は、無いものとして扱う", async () => {
    const path = join(dir, "sessions.json");
    await writeFile(path, JSON.stringify({ "thread-old": "session-old", "thread-1": SESSION }));

    const store = await FileSessionStore.open(path);

    expect(store.get("thread-old")).toBeUndefined();
    expect(store.get("thread-1")).toEqual(SESSION);
  });

  it("保存したときの時刻を、最後に動いた時刻として覚える", async () => {
    const path = join(dir, "sessions.json");
    const store = await FileSessionStore.open(path, { now: () => Date.parse("2026-12-01T00:00:00Z") });

    await store.set("thread-1", SESSION);

    expect(store.entries()).toEqual([{ threadId: "thread-1", session: SESSION, lastActiveAt: Date.parse("2026-12-01T00:00:00Z") }]);
    expect((await FileSessionStore.open(path)).entries()[0]?.lastActiveAt).toBe(Date.parse("2026-12-01T00:00:00Z"));
  });

  it("touch すると、セッションを変えずに最後に動いた時刻だけを進める", async () => {
    let now = Date.parse("2026-12-01T00:00:00Z");
    const path = join(dir, "sessions.json");
    const store = await FileSessionStore.open(path, { now: () => now });
    await store.set("thread-1", SESSION);

    now = Date.parse("2026-12-05T00:00:00Z");
    await store.touch("thread-1");

    expect(store.get("thread-1")).toEqual(SESSION);
    expect((await FileSessionStore.open(path)).entries()[0]?.lastActiveAt).toBe(now);
  });

  it("対応の無いスレッドを touch しても、対応を作らない", async () => {
    const store = await FileSessionStore.open(join(dir, "sessions.json"));

    await store.touch("thread-unknown");

    expect(store.entries()).toEqual([]);
  });

  it("最後に動いた時刻を持たない対応は、開いた時刻を最後に動いた時刻として書き戻す", async () => {
    const path = join(dir, "sessions.json");
    await writeFile(path, JSON.stringify({ "thread-1": SESSION }));
    const openedAt = Date.parse("2026-12-10T00:00:00Z");

    await FileSessionStore.open(path, { now: () => openedAt });
    const reopened = await FileSessionStore.open(path, { now: () => openedAt + 1_000 });

    expect(reopened.entries()[0]?.lastActiveAt).toBe(openedAt);
  });

  describe("チーフが始めた印（ADR-0028）", () => {
    const TARGET = { org: "some-org", repo: "some-repo" };

    it("チーフが始めたスレッドの依頼のリポジトリを、開き直しても覚えている", async () => {
      const path = join(dir, "sessions.json");
      await (await FileSessionStore.open(path)).set("thread-1", SESSION, TARGET);

      const reopened = await FileSessionStore.open(path);

      expect(reopened.delegatedTarget("thread-1")).toEqual(TARGET);
      expect(reopened.get("thread-1")).toEqual(SESSION);
    });

    it("印を渡さずに保存したスレッドは、チーフが始めたものとして扱わない", async () => {
      const store = await FileSessionStore.open(join(dir, "sessions.json"));

      await store.set("thread-1", SESSION);

      expect(store.delegatedTarget("thread-1")).toBeUndefined();
    });

    it("touch しても印は消えない", async () => {
      const path = join(dir, "sessions.json");
      const store = await FileSessionStore.open(path);
      await store.set("thread-1", SESSION, TARGET);

      await store.touch("thread-1");

      expect((await FileSessionStore.open(path)).delegatedTarget("thread-1")).toEqual(TARGET);
    });

    it("印の形が読めない行は、対応は残し、チーフが始めたものとして扱わない", async () => {
      const path = join(dir, "sessions.json");
      await writeFile(path, JSON.stringify({ "thread-1": { ...SESSION, lastActiveAt: new Date(0).toISOString(), delegated: { org: 1 } } }));

      const store = await FileSessionStore.open(path);

      expect(store.get("thread-1")).toEqual(SESSION);
      expect(store.delegatedTarget("thread-1")).toBeUndefined();
    });
  });

  it("同時に何度保存しても、どれも失敗せず、開き直すと最後の状態になっている", async () => {
    const path = join(dir, "sessions.json");
    const store = await FileSessionStore.open(path);

    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? store.set(`thread-${i}`, SESSION) : store.touch(`thread-${i - 1}`))));

    expect((await FileSessionStore.open(path)).entries()).toHaveLength(10);
  });

  describe("チーフが続けた回数と、主人が返信したとき（ADR-0028、ADR-0036）", () => {
    const TARGET = { org: "some-org", repo: "some-repo" };

    it("続けた回数を数え、開き直しても覚えている", async () => {
      const path = join(dir, "sessions.json");
      const store = await FileSessionStore.open(path);
      await store.set("thread-1", SESSION, TARGET);

      await store.countContinue("thread-1");
      await store.countContinue("thread-1");

      expect((await FileSessionStore.open(path)).continues("thread-1")).toBe(2);
    });

    it("主人が返信すると、続けた回数を数え直し、チーフが始めた印は残す（ADR-0036）", async () => {
      const path = join(dir, "sessions.json");
      const store = await FileSessionStore.open(path);
      await store.set("thread-1", SESSION, TARGET);
      await store.countContinue("thread-1");

      await store.ownerReplied("thread-1");
      const reopened = await FileSessionStore.open(path);

      expect(reopened.delegatedTarget("thread-1")).toEqual(TARGET);
      expect(reopened.continues("thread-1")).toBe(0);
      expect(reopened.get("thread-1")).toEqual(SESSION);
    });

    it("主人が返信しても、引き取った印は付けない（ADR-0036）", async () => {
      const path = join(dir, "sessions.json");
      const store = await FileSessionStore.open(path);
      await store.set("thread-1", SESSION, TARGET);
      await store.set("thread-2", SESSION);

      await store.ownerReplied("thread-1");
      await store.ownerReplied("thread-2");
      const reopened = await FileSessionStore.open(path);

      expect(reopened.takenOver("thread-1")).toBe(false);
      expect(reopened.takenOver("thread-2")).toBe(false);
    });

    it("前の版で主人が引き取った印のある行は、開き直しても引き取ったものとして覚えている", async () => {
      const path = join(dir, "sessions.json");
      await writeFile(path, JSON.stringify({ "thread-1": { ...SESSION, lastActiveAt: "2026-12-19T00:00:00.000Z", takenOver: true } }));

      const store = await FileSessionStore.open(path);

      expect(store.takenOver("thread-1")).toBe(true);
      expect(store.delegatedTarget("thread-1")).toBeUndefined();
    });
  });

  describe("前の版のスレッドに印を補う（ADR-0028）", () => {
    const TARGET = { org: "some-org", repo: "some-repo" };

    it("印も回数も無い行に、チーフが始めた印を補って保存する", async () => {
      const path = join(dir, "sessions.json");
      const store = await FileSessionStore.open(path);
      await store.set("thread-1", SESSION);

      expect(await store.markDelegated("thread-1", TARGET)).toBe(true);

      expect((await FileSessionStore.open(path)).delegatedTarget("thread-1")).toEqual(TARGET);
    });

    it("前の版で主人が引き取った行には、印を戻さない", async () => {
      const path = join(dir, "sessions.json");
      await writeFile(path, JSON.stringify({ "thread-1": { ...SESSION, lastActiveAt: "2026-12-19T00:00:00.000Z", takenOver: true } }));
      const store = await FileSessionStore.open(path);

      expect(await store.markDelegated("thread-1", TARGET)).toBe(false);
      expect(store.delegatedTarget("thread-1")).toBeUndefined();
    });

    it("印か回数がすでにある行と、対応の無いスレッドには補わない", async () => {
      const store = await FileSessionStore.open(join(dir, "sessions.json"));
      await store.set("thread-1", SESSION, { org: "other-org", repo: "x" });

      expect(await store.markDelegated("thread-1", TARGET)).toBe(false);
      expect(await store.markDelegated("thread-unknown", TARGET)).toBe(false);
      expect(store.delegatedTarget("thread-1")).toEqual({ org: "other-org", repo: "x" });
      expect(store.get("thread-unknown")).toBeUndefined();
    });
  });
});
