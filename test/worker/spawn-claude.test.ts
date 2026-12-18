import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeRunner } from "../../src/worker/spawn-claude";

let dir: string;
let fakeClaude: string;

// 本物の claude の代わりに、受け取った引数・stdin・作業ディレクトリを結果に詰めて返すスクリプトを使う
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "banto-claude-"));
  fakeClaude = join(dir, "fake-claude");
  await writeFile(
    fakeClaude,
    `#!/usr/bin/env bun
const prompt = await Bun.stdin.text();
if (prompt === "fail") { console.error("boom"); process.exit(2); }
console.log(JSON.stringify({ type: "result", is_error: false, result: JSON.stringify({ args: process.argv.slice(2), prompt, cwd: process.cwd(), envKeys: Object.keys(process.env) }), permission_denials: [] }));
`,
  );
  await chmod(fakeClaude, 0o755);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("createClaudeRunner", () => {
  it("プロンプトを引数ではなく標準入力で渡す", async () => {
    const run = createClaudeRunner({ command: fakeClaude, cwd: dir });

    const outcome = await run({ kind: "start", sessionId: "s-1" }, "--dangerously-skip-permissions");

    if (!outcome.ok) throw new Error(outcome.error);
    const seen = JSON.parse(outcome.text);
    expect(seen.prompt).toBe("--dangerously-skip-permissions");
    expect(seen.args).not.toContain("--dangerously-skip-permissions");
    expect(seen.args).toContain("s-1");
  });

  it("指定した作業ディレクトリで動かす", async () => {
    const run = createClaudeRunner({ command: fakeClaude, cwd: dir });

    const outcome = await run({ kind: "resume", sessionId: "s-1" }, "hi");

    if (!outcome.ok) throw new Error(outcome.error);
    expect(JSON.parse(outcome.text).cwd).toBe(dir);
  });

  it("banto 自身の設定（Slack のトークンなど）は手代の環境に渡さない", async () => {
    const run = createClaudeRunner({
      command: fakeClaude,
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: "/home/someone", BANTO_WORKER_SLACK_BOT_TOKEN: "secret" },
    });

    const outcome = await run({ kind: "start", sessionId: "s-1" }, "hi");

    if (!outcome.ok) throw new Error(outcome.error);
    const envKeys: string[] = JSON.parse(outcome.text).envKeys;
    expect(envKeys).toContain("HOME");
    expect(envKeys).not.toContain("BANTO_WORKER_SLACK_BOT_TOKEN");
  });

  it("Slack CLI が渡すトークンも手代の環境に渡さない", async () => {
    const run = createClaudeRunner({
      command: fakeClaude,
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", SLACK_APP_TOKEN: "x", SLACK_BOT_TOKEN: "x", SLACK_CLI_XAPP: "x", SLACK_CLI_XOXB: "x" },
    });

    const outcome = await run({ kind: "start", sessionId: "s-1" }, "hi");

    if (!outcome.ok) throw new Error(outcome.error);
    const envKeys: string[] = JSON.parse(outcome.text).envKeys;
    expect(envKeys.filter((key) => key.startsWith("SLACK_"))).toEqual([]);
  });

  it("API key は手代の環境に渡さず、サブスクリプションのログインで動かす", async () => {
    const run = createClaudeRunner({
      command: fakeClaude,
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", ANTHROPIC_API_KEY: "sk-x", ANTHROPIC_AUTH_TOKEN: "x", ANTHROPIC_MODEL: "kept" },
    });

    const outcome = await run({ kind: "start", sessionId: "s-1" }, "hi");

    if (!outcome.ok) throw new Error(outcome.error);
    const envKeys: string[] = JSON.parse(outcome.text).envKeys;
    expect(envKeys).not.toContain("ANTHROPIC_API_KEY");
    expect(envKeys).not.toContain("ANTHROPIC_AUTH_TOKEN");
    expect(envKeys).toContain("ANTHROPIC_MODEL");
  });

  it("結果を出さずに終わったら、終了コードと stderr を添えて失敗にする", async () => {
    const run = createClaudeRunner({ command: fakeClaude, cwd: dir });

    const outcome = await run({ kind: "start", sessionId: "s-1" }, "fail");

    expect(outcome).toEqual({ ok: false, error: expect.stringMatching(/2[\s\S]*boom/) });
  });
});
