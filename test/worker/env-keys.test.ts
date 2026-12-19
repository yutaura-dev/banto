import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnvKeysHandler, parseEnvKeys } from "../../src/worker/env-keys";

describe("parseEnvKeys", () => {
  it("key ごとに、値が空かどうかだけを返す", () => {
    expect(parseEnvKeys("A=1\nB=\n")).toEqual([
      { key: "A", empty: false },
      { key: "B", empty: true },
    ]);
  });

  it("空行とコメントの行は飛ばす", () => {
    expect(parseEnvKeys("# comment\n\n  # indented\nA=1")).toEqual([{ key: "A", empty: false }]);
  });

  it("export を付けた行も key として読む", () => {
    expect(parseEnvKeys("export TOKEN=abc")).toEqual([{ key: "TOKEN", empty: false }]);
  });

  it("引用符だけの値は空とみなす", () => {
    expect(parseEnvKeys(`A=""\nB=''\nC=" "`)).toEqual([
      { key: "A", empty: true },
      { key: "B", empty: true },
      { key: "C", empty: false },
    ]);
  });

  it("値の無い行末のコメントだけなら空とみなす", () => {
    expect(parseEnvKeys("A= # あとで入れる")).toEqual([{ key: "A", empty: true }]);
  });

  it("引用符の中で改行した値は 1 つの key として読み、続きの行を key と取り違えない", () => {
    expect(parseEnvKeys(`KEY="-----BEGIN\nNOT_A_KEY=x\n-----END"\nNEXT=1`)).toEqual([
      { key: "KEY", empty: false },
      { key: "NEXT", empty: false },
    ]);
  });

  it("同じ key が二度あれば、後の行で決める", () => {
    expect(parseEnvKeys("A=1\nA=")).toEqual([{ key: "A", empty: true }]);
  });

  it("= の無い行は key として扱わない", () => {
    expect(parseEnvKeys("garbage\nA=1")).toEqual([{ key: "A", empty: false }]);
  });
});

describe("createEnvKeysHandler", () => {
  let base: string;
  let worktree: string;
  let checkout: string;
  let outside: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "banto-env-keys-"));
    worktree = join(base, "worktree");
    checkout = join(base, "checkout");
    outside = join(base, "outside");
    for (const dir of [worktree, checkout, outside]) await mkdir(dir, { recursive: true });
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const handler = () => createEnvKeysHandler({ cwd: worktree, roots: [worktree, checkout] });

  it("worktree の中の .env*.local は、作業ディレクトリからの相対パスで指定できる", async () => {
    await writeFile(join(worktree, ".env.local"), "TOKEN=super-secret\nEMPTY=\n");

    const result = await handler()({ path: ".env.local" });

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      keys: [
        { key: "TOKEN", empty: false },
        { key: "EMPTY", empty: true },
      ],
    });
  });

  it("返す文に値を含めない", async () => {
    await writeFile(join(worktree, ".env.development.local"), "TOKEN=super-secret\n");

    const result = await handler()({ path: ".env.development.local" });

    expect(result.content[0]?.text).not.toContain("super-secret");
  });

  it("元の checkout の中の .env*.local は、絶対パスで指定できる", async () => {
    await writeFile(join(checkout, ".env.local"), "A=1\n");

    const result = await handler()({ path: join(checkout, ".env.local") });

    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({ keys: [{ key: "A", empty: false }] });
  });

  it("worktree と checkout の外のファイルは断る", async () => {
    await writeFile(join(outside, ".env.local"), "A=1\n");

    const result = await handler()({ path: join(outside, ".env.local") });

    expect(result.isError).toBe(true);
  });

  it(".. で外へ出る指定は断る", async () => {
    await writeFile(join(outside, ".env.local"), "A=1\n");

    const result = await handler()({ path: "../outside/.env.local" });

    expect(result.isError).toBe(true);
  });

  it(".env*.local でないファイルは断る", async () => {
    await writeFile(join(worktree, "config.txt"), "A=1\n");

    const result = await handler()({ path: "config.txt" });

    expect(result.isError).toBe(true);
  });

  it("worktree の中の .env*.local という名前のリンクでも、行き先が外なら断る", async () => {
    await writeFile(join(outside, ".env.local"), "A=1\n");
    await symlink(join(outside, ".env.local"), join(worktree, ".env.local"));

    const result = await handler()({ path: ".env.local" });

    expect(result.isError).toBe(true);
  });

  it("行き先が .env*.local でないリンクは、中にあっても断る", async () => {
    await writeFile(join(worktree, "notes.txt"), "A=1\n");
    await symlink(join(worktree, "notes.txt"), join(worktree, ".env.local"));

    const result = await handler()({ path: ".env.local" });

    expect(result.isError).toBe(true);
  });

  it("ファイルが無ければ、無いと伝える", async () => {
    const result = await handler()({ path: ".env.local" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("見つかりません");
  });
});
