import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { bantoAllowedTools, chiefBantoTools, developerBantoTools } from "../src/banto-tools";
import { AGENT_DEFINITIONS } from "./support/agent-definitions";

const noop = async () => ({ content: [] });
const BLOCKS = { schema: z.array(z.unknown()), note: "" };

const CHIEF_HANDLERS = {
  reply: noop,
  post: noop,
  postImage: noop,
  delegate: noop,
  continueWorker: noop,
  answer: noop,
  showSettings: noop,
  changeSettings: noop,
};

function names(tools: readonly { name: string }[]): string[] {
  return tools.map((tool) => tool.name).sort();
}

describe("チーフの banto の道具", () => {
  it("デプロイと NixOS の switch を設定したときに組み立てる道具の並びは、チーフの定義の tools.banto と同じ", () => {
    const tools = chiefBantoTools({ ...CHIEF_HANDLERS, deploy: noop, nixosSwitch: noop, blocks: BLOCKS });

    expect(names(tools)).toEqual([...AGENT_DEFINITIONS.chief.tools.banto].sort());
  });

  it("デプロイと NixOS の switch を設定しないときは、その道具を組み立てない", () => {
    const tools = chiefBantoTools({ ...CHIEF_HANDLERS, blocks: BLOCKS });

    expect(names(tools)).toEqual(AGENT_DEFINITIONS.chief.tools.banto.filter((name) => name !== "deploy" && name !== "nixos_switch").sort());
  });
});

describe("担当の banto の道具", () => {
  it("組み立てる道具の並びは、担当の定義の tools.banto と同じ", () => {
    const tools = developerBantoTools({ envKeys: noop });

    expect(names(tools)).toEqual([...AGENT_DEFINITIONS.developer.tools.banto].sort());
  });
});

describe("bantoAllowedTools", () => {
  it("組み立てた道具を、banto の MCP サーバーの道具の名前にして、尋ねずに使わせる並びにする", () => {
    const tools = developerBantoTools({ envKeys: noop });

    expect(bantoAllowedTools(tools)).toEqual(["mcp__banto__env_keys"]);
  });
});
