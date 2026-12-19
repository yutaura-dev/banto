import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mainPermissionSettings } from "../../src/worker/file-access";

// 同梱の CLI を、台本どおりに Write を 1 回呼ぶ偽の Messages API につないで動かす。
// ルールの形だけを確かめるテストでは、glob の `*` が `/` をまたぐか、Edit のルールが Write の道具に効くかといった
// CLI の側の解釈を確かめられず、SDK を上げて解釈が変わっても気づけないため
let writeTarget = "";
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({});
    const body = (await request.json()) as { messages: { content: unknown }[]; tools?: { name: string }[]; model: string; stream?: boolean };
    const last = body.messages.at(-1)?.content;
    const answered = Array.isArray(last) && last.some((block: { type?: string }) => block.type === "tool_result");
    const canWrite = (body.tools ?? []).some((tool) => tool.name === "Write");
    const toolUse = !answered && canWrite;
    const events: string[] = [];
    const push = (type: string, data: Record<string, unknown>) => events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    push("message_start", { message: { id: "msg", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    if (toolUse) {
      push("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Write", input: {} } });
      push("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ file_path: writeTarget, content: "x" }) } });
    } else {
      push("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      push("content_block_delta", { index: 0, delta: { type: "text_delta", text: "done" } });
    }
    push("content_block_stop", { index: 0 });
    push("message_delta", { delta: { stop_reason: toolUse ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } });
    push("message_stop", {});
    if (body.stream !== true) return Response.json({ id: "msg", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    return new Response(events.join(""), { headers: { "content-type": "text/event-stream" } });
  },
});

let stateDir = "";

beforeAll(() => {
  stateDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "banto-state-"));
  for (const dir of ["main/images", "main/sub", "main/.claude", "repos/org/repo/.git/hooks", "repos/org/repo/.claude", "repos/org/repo/src", "home/.claude", "supervisor", "source.git", "releases/abc", "worktrees", "tools/bun/bin", "config"]) mkdirSync(join(stateDir, dir), { recursive: true });
});

afterAll(() => {
  server.stop(true);
  rmSync(stateDir, { recursive: true, force: true });
});

/** 番頭と同じ deny のルールで、Write を 1 回試す。書けたかと、主人に尋ねる側（canUseTool）に回ったかを返す */
async function tryWrite(relativePath: string): Promise<{ written: boolean }> {
  writeTarget = join(stateDir, relativePath);
  const messages = query({
    prompt: "go",
    options: {
      cwd: join(stateDir, "main"),
      // acceptEdits にする理由: 作業ディレクトリの中の書き込みを分類器に回さずに通し、deny のルールの効き目だけを見るため
      permissionMode: "acceptEdits",
      settingSources: [],
      settings: mainPermissionSettings({ stateDir, supervisorDir: join(stateDir, "supervisor"), installDir: stateDir, configDir: join(stateDir, "config"), unitsDirs: [join(stateDir, "units")],
        reposRoot: join(stateDir, "repos"),
        mainCwd: join(stateDir, "main"),
        home: join(stateDir, "home"),
        configHome: join(stateDir, "home", ".config"),
      }),
      env: { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_API_KEY: "test", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      canUseTool: async (_name, input) => ({ behavior: "allow", updatedInput: input }),
      maxTurns: 3,
    },
  });
  await Array.fromAsync(messages);
  return { written: existsSync(writeTarget) };
}

describe("チーフの deny のルールを、同梱の Claude Code に読ませたとき", () => {
  it.each(["worker-sessions.json", "worker-runs.json.tmp", "supervisor/banto-deploy", "source.git/HEAD", "releases/abc/index.ts", "worktrees/a.json", "tools/bun/bin/bun", "config/env", "repos/org/repo/.git/hooks/pre-commit", "repos/org/repo/.git/config", "repos/org/repo/.claude/settings.json", "repos/org/repo/.mcp.json", "repos/org/repo/.envrc", "main/.claude/settings.json", "main/.mcp.json", "home/.claude/settings.json", "home/.gitconfig"])(
    "%s への Write は拒まれる",
    async (path) => {
      expect(await tryWrite(path)).toEqual({ written: false });
    },
    30_000,
  );

  it.each(["main/images/x.png", "main/notes.json", "main/sub/deeper.json", "repos/org/repo/src/a.ts"])(
    "チーフの作業ディレクトリの %s は直下の JSON のルールに当たらず、Write が通る",
    async (path) => {
      expect(await tryWrite(path)).toEqual({ written: true });
    },
    30_000,
  );
});
