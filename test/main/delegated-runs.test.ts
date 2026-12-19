import { describe, expect, it } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileDelegatedRuns } from "../../src/main/delegated-runs";

async function tempPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "banto-delegated-")), "nested", "delegated-runs.json");
}

describe("FileDelegatedRuns", () => {
  it("初めて開いたときは、動いている run が無い", async () => {
    const runs = await FileDelegatedRuns.open(await tempPath());

    expect(runs.list()).toEqual([]);
  });

  it("始めた run と終えた run を保存し、開き直すと終わっていない run だけが残っている", async () => {
    const path = await tempPath();
    const runs = await FileDelegatedRuns.open(path);

    await Promise.all([runs.add("slack:C:1"), runs.add("slack:C:2"), runs.add("slack:C:3")]);
    await runs.remove("slack:C:2");
    const reopened = await FileDelegatedRuns.open(path);

    expect(reopened.list()).toEqual(["slack:C:1", "slack:C:3"]);
  });

  it("壊れたファイルは空として開き、banto の起動を止めない", async () => {
    const path = await tempPath();
    await (await FileDelegatedRuns.open(path)).add("slack:C:1");
    await writeFile(path, "{ broken");
    const warnings: unknown[] = [];

    const runs = await FileDelegatedRuns.open(path, (error) => void warnings.push(error));

    expect(runs.list()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});
