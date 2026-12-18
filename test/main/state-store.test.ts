import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileMainState } from "../../src/main/state-store";

async function tempPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "banto-main-state-")), "nested", "main-state.json");
}

describe("FileMainState", () => {
  it("初めて開いたときは、セッションも読んだ位置も無い", async () => {
    const state = await FileMainState.open(await tempPath());

    expect(state.sessionId).toBeUndefined();
    expect(state.cursor).toBeUndefined();
  });

  it("セッション ID と読んだ位置を保存し、開き直しても読める", async () => {
    const path = await tempPath();
    const state = await FileMainState.open(path);

    await state.saveSessionId("session-1");
    await state.saveCursor("m-9");
    const reopened = await FileMainState.open(path);

    expect(reopened.sessionId).toBe("session-1");
    expect(reopened.cursor).toBe("m-9");
  });

  it("壊れたファイルは空として扱わずにエラーにする", async () => {
    const path = await tempPath();
    const state = await FileMainState.open(path);
    await state.saveCursor("m-1");
    await writeFile(path, "{broken");

    expect(FileMainState.open(path)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("{broken");
  });
});
