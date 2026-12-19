import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BANTO_REVIEW_SKILL_FILE, isBantoPullRequest, loadBantoReviewSkill } from "../../src/worker/banto-review";

const pr = (url: string) => ({ number: 1, url, headSha: "abc" });

describe("isBantoPullRequest", () => {
  it.each(["https://github.com/yutaura-dev/banto/pull/12", "https://github.com/YutaUra-dev/Banto/pull/3"])("banto のリポジトリの PR とみなす: %s", (url) => {
    expect(isBantoPullRequest(pr(url))).toBe(true);
  });

  it.each([
    "https://github.com/some-org/some-repo/pull/12",
    "https://github.com/yutaura-dev/banto-fork/pull/12",
    "https://github.com/other/banto/pull/12",
    "https://github.com/yutaura-dev/banto/pull/12/files",
    "https://example.com/yutaura-dev/banto/pull/12",
    "https://github.com/x/y/pull/1?https://github.com/yutaura-dev/banto/pull/12",
    "",
  ])("banto のリポジトリの PR とみなさない: %s", (url) => {
    expect(isBantoPullRequest(pr(url))).toBe(false);
  });
});

describe("loadBantoReviewSkill", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "banto-review-test-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("リリースの根から、banto の決まりの skill を読む", async () => {
    await mkdir(join(root, "review-skills", "banto-review"), { recursive: true });
    await writeFile(join(root, BANTO_REVIEW_SKILL_FILE), "---\nname: banto-review\n---\n決まり");

    expect(await loadBantoReviewSkill(root)).toContain("決まり");
  });

  it("skill が無ければ投げる", async () => {
    await expect(loadBantoReviewSkill(root)).rejects.toThrow();
  });

  it("skill が空なら投げる", async () => {
    await mkdir(join(root, "review-skills", "banto-review"), { recursive: true });
    await writeFile(join(root, BANTO_REVIEW_SKILL_FILE), "  \n");

    await expect(loadBantoReviewSkill(root)).rejects.toThrow();
  });

  it("このリポジトリに banto の決まりの skill があり、読める", async () => {
    const skill = await loadBantoReviewSkill(join(import.meta.dir, "..", ".."));

    expect(skill).toContain("name: banto-review");
  });

  it("このリポジトリの決まりの skill は、主人・チーフ・担当の呼び名を使い（古い呼び名は読み替えの注記だけ）、人格ファイルとその自動レビューにも触れる（ADR-0029）", async () => {
    const skill = await loadBantoReviewSkill(join(import.meta.dir, "..", ".."));
    const linesWithOldNames = skill.split("\n").filter((line) => /番頭|手代/.test(line));

    expect(linesWithOldNames.every((line) => line.includes("と呼ぶ"))).toBe(true);
    expect(skill).toContain("チーフ");
    expect(skill).toContain("担当");
    expect(skill).toContain("agents/");
    expect(skill).toContain("人格の文の自動レビュー");
  });

  it("このリポジトリの決まりの skill は、担当の書ける範囲（決まり 2）と人格の決まり（決まり 7）の両方で、担当や PR が state の人格の置き場に書けるようにする変更を挙げる", async () => {
    const skill = await loadBantoReviewSkill(join(import.meta.dir, "..", ".."));
    const section = (heading: string) => skill.split(/^### /m).find((part) => part.startsWith(heading)) ?? "";

    expect(section("2.")).toMatch(/人格の置き場（`agents\/`）/);
    expect(section("7.")).toMatch(/担当や PR が.*人格ファイル/);
  });
});

