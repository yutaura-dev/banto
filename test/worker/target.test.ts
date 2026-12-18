import { describe, expect, it } from "bun:test";
import { parseTarget } from "../../src/worker/target";

describe("parseTarget", () => {
  it("先頭の [org/repo] をリポジトリの指定として読み、残りを依頼にする", () => {
    expect(parseTarget("[some-org/some-repo] README を直して")).toEqual({
      kind: "target",
      target: { org: "some-org", repo: "some-repo" },
      prompt: "README を直して",
    });
  });

  it("[org/repo@branch] では base のブランチも読む", () => {
    expect(parseTarget("[some-org/some.repo_2@release/v1]\n直して")).toEqual({
      kind: "target",
      target: { org: "some-org", repo: "some.repo_2", base: "release/v1" },
      prompt: "直して",
    });
  });

  it("先頭に指定が無ければ、指定が無いことを返す", () => {
    expect(parseTarget("README を直して [some-org/some-repo]")).toEqual({ kind: "missing" });
  });

  it("リポジトリの外に出る名前や、使えない文字を含む名前は受け付けない", () => {
    for (const text of ["[../etc] x", "[some-org/..] x", "[some-org/a b] x", "[some-org/repo/extra] x", "[.git/x] x", "[some-org/repo@-x] x"]) {
      expect(parseTarget(text)).toEqual({ kind: "invalid" });
    }
  });

  it("依頼の本文が空なら受け付けない", () => {
    expect(parseTarget("[some-org/some-repo]   ")).toEqual({ kind: "invalid" });
  });
});
