import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSessionStore } from "../../src/worker/session-store";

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

    await first.set("thread-1", "session-1");
    const reopened = await FileSessionStore.open(path);

    expect(reopened.get("thread-1")).toBe("session-1");
  });

  it("壊れたファイルは空として扱わず、開くときにエラーにする", async () => {
    const path = join(dir, "sessions.json");
    await writeFile(path, "{not json");

    await expect(FileSessionStore.open(path)).rejects.toThrow();
  });

  it("保存先のディレクトリが無ければ作る", async () => {
    const store = await FileSessionStore.open(join(dir, "nested", "sessions.json"));

    await store.set("thread-1", "session-1");

    expect((await FileSessionStore.open(join(dir, "nested", "sessions.json"))).get("thread-1")).toBe("session-1");
  });
});
