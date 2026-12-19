import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBantoReviewPlugin, buildReviewerPlugin } from "../../src/worker/review-agent";

// 同梱の CLI を、台本どおりに banto の決まりの skill を 1 回呼ぶ偽の Messages API につないで動かす。
// query を mock したテストでは、banto が作った 2 つ目の plugin を CLI が本当に読み込み、skill の中身がモデルに届くかを確かめられないため
const SKILL_MARKER = "動いている版の決まりの目印-7f3a";
const requests: string[] = [];
let skillToCall = "";
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({});
    const raw = await request.text();
    requests.push(raw);
    const body = JSON.parse(raw) as { messages: { content: unknown }[]; model: string; stream?: boolean };
    const last = body.messages.at(-1)?.content;
    const answered = Array.isArray(last) && last.some((block: { type?: string }) => block.type === "tool_result");
    const toolUse = !answered && body.stream === true;
    const events: string[] = [];
    const push = (type: string, data: Record<string, unknown>) => events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    push("message_start", { message: { id: "msg", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    if (toolUse) {
      push("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Skill", input: {} } });
      push("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ skill: skillToCall }) } });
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

let base = "";
let webappPlugin = "";
let bantoPlugin = "";

beforeAll(async () => {
  base = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "banto-review-plugin-"));
  const source = join(base, "toolkit");
  await mkdir(join(source, "skills", "webapp-review"), { recursive: true });
  await writeFile(join(source, "skills", "webapp-review", "SKILL.md"), "---\nname: webapp-review\ndescription: レビュー\n---\nwebapp-review の本文\n");
  await mkdir(join(source, "agents"));
  await mkdir(join(base, "checkout"));
  webappPlugin = (await buildReviewerPlugin(source, join(base, "plugin"))).dir;
  bantoPlugin = await buildBantoReviewPlugin(`---\nname: banto-review\ndescription: banto の決まり\n---\n${SKILL_MARKER}\n`, join(base, "banto-plugin"));
});

afterAll(async () => {
  server.stop(true);
  await rm(base, { recursive: true, force: true });
});

async function run(skill: string) {
  skillToCall = skill;
  requests.length = 0;
  const events: { post: string[]; failed: string[] } = { post: [], failed: [] };
  let init: { skills?: string[]; plugins?: { name: string }[] } = {};
  const messages = query({
    prompt: "go",
    options: {
      cwd: join(base, "checkout"),
      settingSources: [],
      plugins: [
        { type: "local", path: webappPlugin, skipMcpDiscovery: true },
        { type: "local", path: bantoPlugin, skipMcpDiscovery: true },
      ] as never,
      skills: ["yutaura-toolkit:webapp-review", "banto:banto-review"] as never,
      allowedTools: ["Skill"],
      mcpServers: {},
      strictMcpConfig: true,
      env: { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_API_KEY: "test", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      hooks: {
        PostToolUse: [{ hooks: [async (input) => (events.post.push(String((input as { tool_name?: unknown }).tool_name)), {})] }],
        PostToolUseFailure: [{ hooks: [async (input) => (events.failed.push(String((input as { tool_name?: unknown }).tool_name)), {})] }],
      },
      canUseTool: async (_name, input) => ({ behavior: "allow", updatedInput: input }),
      maxTurns: 3,
    },
  });
  for await (const message of messages) {
    const { type, subtype } = message as { type?: string; subtype?: string };
    if (type === "system" && subtype === "init") init = message as typeof init;
  }
  return { init, events, requests: [...requests] };
}

describe("banto が作った決まりの plugin を、同梱の Claude Code に 2 つ目の plugin として渡したとき", () => {
  it("読み込まれた skill の一覧に banto:banto-review が載り、呼ぶと成功し、中身がモデルに届く", async () => {
    const { init, events, requests: sent } = await run("banto:banto-review");

    expect(init.skills).toEqual(expect.arrayContaining(["yutaura-toolkit:webapp-review", "banto:banto-review"]));
    expect(init.plugins?.map((plugin) => plugin.name)).toEqual(expect.arrayContaining(["yutaura-toolkit", "banto"]));
    expect(events.post).toContain("Skill");
    expect(events.failed).toEqual([]);
    expect(sent.some((body) => body.includes(SKILL_MARKER))).toBe(true);
  }, 60_000);

  it("無い skill を呼ぶと、呼び出しはエラーの結果になり、成功の PostToolUse は来ない", async () => {
    const { events, requests: sent } = await run("banto:no-such-skill");

    expect(sent.some((body) => body.includes('"tool_use_id":"toolu_1"') && body.includes('"is_error":true'))).toBe(true);
    expect(events.post).not.toContain("Skill");
  }, 60_000);
});
