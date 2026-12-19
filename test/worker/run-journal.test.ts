import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileRunJournal } from "../../src/worker/run-journal";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "banto-runs-"));
}

describe("FileRunJournal", () => {
  it("初めて開いたときは、終わっていない run が無い", async () => {
    const journal = await FileRunJournal.open(join(await tempDir(), "nested", "worker-runs.json"));

    expect(journal.list()).toEqual([]);
  });

  it("始めた run と終えた run を保存し、開き直すと終わっていない run だけが、起点と再開の回数とともに残っている", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    const journal = await FileRunJournal.open(path);

    await Promise.all([
      journal.add({ threadId: "slack:C:1", origin: "delegate", resumes: 0 }),
      journal.add({ threadId: "slack:C:2", origin: "owner", resumes: 0 }),
      journal.add({ threadId: "slack:C:3", origin: "owner", resumes: 1 }),
    ]);
    await journal.remove("slack:C:2");
    const reopened = await FileRunJournal.open(path);

    expect(reopened.list()).toEqual([
      { threadId: "slack:C:1", origin: "delegate", resumes: 0 },
      { threadId: "slack:C:3", origin: "owner", resumes: 1 },
    ]);
  });

  it("同じスレッドを記録し直すと、前の記録を置き換える", async () => {
    const journal = await FileRunJournal.open(join(await tempDir(), "worker-runs.json"));

    await journal.add({ threadId: "slack:C:1", origin: "delegate", resumes: 0 });
    await journal.add({ threadId: "slack:C:1", origin: "delegate", resumes: 1 });

    expect(journal.list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 1 }]);
  });

  it("前の版が残した、番頭が頼んだ run の記録（スレッドの配列）を、まだ再開していない番頭の run として取り込み、古いファイルを消す", async () => {
    const dir = await tempDir();
    const legacyPath = join(dir, "delegated-runs.json");
    await writeFile(legacyPath, JSON.stringify(["slack:C:1"]));

    const journal = await FileRunJournal.open(join(dir, "worker-runs.json"), { legacyDelegatedPath: legacyPath });
    const reopened = await FileRunJournal.open(join(dir, "worker-runs.json"), { legacyDelegatedPath: legacyPath });

    expect(journal.list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 0 }]);
    expect(reopened.list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 0 }]);
    expect(readFile(legacyPath, "utf8")).rejects.toThrow();
  });

  it("壊れたファイルは空として開き、banto の起動を止めない", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    await writeFile(path, "{ broken");
    const warnings: unknown[] = [];

    const journal = await FileRunJournal.open(path, { onCorrupt: (error) => void warnings.push(error) });

    expect(journal.list()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("形の読めない行は捨て、読める行だけを残す", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    await writeFile(path, JSON.stringify([{ threadId: "slack:C:1", origin: "delegate", resumes: 0 }, { threadId: 1 }, { threadId: "slack:C:2", origin: "x", resumes: 0 }]));

    const journal = await FileRunJournal.open(path);

    expect(journal.list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 0 }]);
  });
});
