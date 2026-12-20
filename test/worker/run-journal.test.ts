import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileRunJournal, MAX_RECORDED_PROMPT_BYTES, recordablePrompt, TRUNCATED_PROMPT_NOTE } from "../../src/worker/run-journal";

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

  it("保留した印も保存し、開き直すと読める", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    const journal = await FileRunJournal.open(path);

    await journal.add({ threadId: "slack:C:1", origin: "delegate", resumes: 0, held: true });
    const reopened = await FileRunJournal.open(path);

    expect(reopened.list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 0, held: true }]);
  });

  it("同じスレッドを記録し直すと、前の記録を置き換える", async () => {
    const journal = await FileRunJournal.open(join(await tempDir(), "worker-runs.json"));

    await journal.add({ threadId: "slack:C:1", origin: "delegate", resumes: 0 });
    await journal.add({ threadId: "slack:C:1", origin: "delegate", resumes: 1 });

    expect(journal.list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 1 }]);
  });

  it("前の版が残した、チーフが頼んだ run の記録（スレッドの配列）を、まだ再開していないチーフの run として取り込み、古いファイルを消す", async () => {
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
  it("レビューの段の進み具合も保存し、開き直すと読める", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    const review = {
      report: "PR を作りました",
      reviews: 1,
      fixes: 0,
      fixing: true,
      startedAt: 1_700_000_000_000,
      pr: { number: 12, url: "https://github.com/o/r/pull/12", headSha: "abc123" },
      verdict: { temperature: "要修正" as const, findings: [{ severity: "High" as const, location: "a.ts:1", summary: "x" }] },
      files: ["a.ts"],
      alerts: ["機微なパスを変えています: .github/x.yml"],
      sensitiveFixPaths: [".claude/settings.json"],
    };
    const journal = await FileRunJournal.open(path);

    await journal.add({ threadId: "slack:C:1", origin: "delegate", resumes: 0, target: { org: "o", repo: "r" }, review });
    const reopened = await FileRunJournal.open(path);

    expect(reopened.list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 0, target: { org: "o", repo: "r" }, review }]);
  });

  it("head の SHA が無い PR の記録は、PR を捨てて読む", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    const review = { report: "r", reviews: 1, fixes: 0, fixing: false, startedAt: 0, pr: { number: 12, url: "https://github.com/o/r/pull/12" } };
    await writeFile(path, JSON.stringify([{ threadId: "slack:C:1", origin: "delegate", resumes: 0, review }]));

    const journal = await FileRunJournal.open(path);

    expect(journal.list()[0]?.review).toEqual({ report: "r", reviews: 1, fixes: 0, fixing: false, startedAt: 0 });
  });

  it("段に入った時刻が無いレビューの段の記録は、進み具合を捨てて担当の run として残す", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    const review = { report: "r", reviews: 0, fixes: 0, fixing: false };
    await writeFile(path, JSON.stringify([{ threadId: "slack:C:1", origin: "delegate", resumes: 0, review }]));

    const journal = await FileRunJournal.open(path);

    expect(journal.list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 0 }]);
  });

  it("記録のファイルは本人だけが読み書きできる（0600）", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    const journal = await FileRunJournal.open(path);

    await journal.add({ threadId: "slack:C:1", origin: "delegate", resumes: 0 });

    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("レビューの段の進み具合が読めない記録は、進み具合を捨てて担当の run として残す", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    await writeFile(path, JSON.stringify([{ threadId: "slack:C:1", origin: "delegate", resumes: 0, review: { reviews: "x" } }]));

    const journal = await FileRunJournal.open(path);

    expect(journal.list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 0 }]);
  });
});

describe("チーフの文の記録（ADR-0028）", () => {
  it("チーフの文を保存し、開き直しても残っている", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    const journal = await FileRunJournal.open(path);

    await journal.add({ threadId: "slack:C:1", origin: "delegate", resumes: 0, target: { org: "o", repo: "r" }, prompt: "テストを直して" });

    expect((await FileRunJournal.open(path)).list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 0, target: { org: "o", repo: "r" }, prompt: "テストを直して" }]);
  });

  it("文字列でない文は読み捨て、run の記録は残す", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    await writeFile(path, JSON.stringify([{ threadId: "slack:C:1", origin: "delegate", resumes: 0, prompt: { text: "x" } }]));

    expect((await FileRunJournal.open(path)).list()).toEqual([{ threadId: "slack:C:1", origin: "delegate", resumes: 0 }]);
  });

  it("上限を超える文は、ファイルから読むときにも切り詰めて、その注記を残す", async () => {
    const path = join(await tempDir(), "worker-runs.json");
    await writeFile(path, JSON.stringify([{ threadId: "slack:C:1", origin: "delegate", resumes: 0, prompt: "あ".repeat(MAX_RECORDED_PROMPT_BYTES) }]));

    const prompt = (await FileRunJournal.open(path)).list()[0]?.prompt ?? "";

    expect(new TextEncoder().encode(prompt).length).toBeLessThanOrEqual(MAX_RECORDED_PROMPT_BYTES);
    expect(prompt.endsWith(TRUNCATED_PROMPT_NOTE)).toBe(true);
  });
});

describe("recordablePrompt", () => {
  it("上限までの文はそのまま返す", () => {
    const prompt = "a".repeat(MAX_RECORDED_PROMPT_BYTES);

    expect(recordablePrompt(prompt)).toBe(prompt);
  });

  it("上限を超える文は、文字の途中で切らずに上限の中に収め、切り詰めた注記を付ける", () => {
    const prompt = `${"a".repeat(MAX_RECORDED_PROMPT_BYTES - 1)}あいう`;

    const recorded = recordablePrompt(prompt);

    expect(new TextEncoder().encode(recorded).length).toBeLessThanOrEqual(MAX_RECORDED_PROMPT_BYTES);
    expect(recorded.endsWith(`\n\n${TRUNCATED_PROMPT_NOTE}`)).toBe(true);
    expect(recorded).not.toContain("�");
    expect(prompt.startsWith(recorded.slice(0, -(TRUNCATED_PROMPT_NOTE.length + 2)))).toBe(true);
  });
});
