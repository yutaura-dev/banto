import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition, AgentId } from "../src/agent-definition";
import { AppliedDefinitionStore, DEFINITION_BASELINE, DefinitionGate, definitionSource, type DefinitionGateDeps, type EffectiveFields } from "../src/agent-definition-gate";
import { AGENT_DEFINITIONS } from "./support/agent-definitions";
import type { ChannelLookup } from "../src/agent-definition-policy";
import type { ApprovalOutcome } from "../src/worker/approval";

const PERSONA = { name: "作り物の将", iconEmoji: ":fake-general:", character: "落ち着いて話す。" };

const CHIEF: AgentDefinition = {
  id: "chief",
  persona: { ...PERSONA, name: "作り物の大将" },
  instructions: "## 返事\n\n- 短く",
  tools: { banto: ["reply", "delegate"], disallow: [] },
  channels: { listen: ["#talk"], post: ["#talk", "#work"] },
  checkin: false,
  repos: [],
  mergeRepos: ["example-org/base"],
  delegatesTo: ["developer"],
  questionsTo: "owner",
  skills: [],
};

const DEVELOPER: AgentDefinition = {
  id: "developer",
  persona: PERSONA,
  instructions: "## 仕事\n\n- 手堅く",
  tools: { banto: ["env_keys"], disallow: [] },
  channels: { listen: ["#work"], post: ["#work"] },
  checkin: true,
  repos: ["*"],
  mergeRepos: [],
  delegatesTo: [],
  questionsTo: "requester",
  skills: [],
};

const BASELINE: Record<AgentId, EffectiveFields> = {
  chief: { tools: { banto: ["reply", "delegate"], disallow: [] }, repos: [] },
  developer: { tools: { banto: ["env_keys"], disallow: [] }, repos: ["*"] },
};

const CHANNELS: Record<string, ReturnType<ChannelLookup>> = {
  talk: { kind: "found", id: "C000TALK" },
  work: { kind: "found", id: "C000WORK" },
  more: { kind: "found", id: "C000MORE" },
};

type Asked = { id: AgentId; input: Record<string, unknown> };

let dir: string;
let storePath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "definition-gate-"));
  storePath = join(dir, "agent-definitions-applied.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup(
  options: {
    definitions?: Partial<Record<AgentId, AgentDefinition>>;
    reload?: Partial<Record<AgentId, AgentDefinition>>;
    outcome?: ApprovalOutcome | ((id: AgentId) => ApprovalOutcome);
    source?: string;
  } = {},
) {
  const definitions = { chief: CHIEF, developer: DEVELOPER, ...options.definitions };
  const asked: Asked[] = [];
  const notices: { id: AgentId; text: string }[] = [];
  const warnings: string[] = [];
  const applied: AgentId[] = [];
  const deps: DefinitionGateDeps = {
    definitions,
    reload: async (id) => options.reload?.[id] ?? definitions[id],
    baseline: BASELINE,
    toolLimits: { chief: ["reply", "post", "delegate"], developer: ["env_keys"] },
    allowedOrgs: new Set(["example-org"]),
    managementChannelIds: new Set(),
    resolveChannels: async () => (name) => CHANNELS[name] ?? { kind: "missing" },
    store: new AppliedDefinitionStore(storePath, (message) => warnings.push(message)),
    source: options.source ?? "release 1111111",
    labels: { chief: "チーフ", developer: "担当" },
    ask: async (id, input) => {
      asked.push({ id, input });
      const outcome = options.outcome ?? { kind: "allow", by: "OWNER" };
      return typeof outcome === "function" ? outcome(id) : outcome;
    },
    notify: async (id, text) => void notices.push({ id, text }),
    onApplied: (id) => void applied.push(id),
    warn: (message) => warnings.push(message),
  };
  return { deps, asked, notices, warnings, applied };
}

async function approveAll(): Promise<void> {
  const { deps } = setup();
  const gate = await DefinitionGate.open(deps);
  await gate.review();
}

describe("覚えた定義が無いとき", () => {
  it("カードが通るまでは基盤の既定で動き、すべての欄を尋ねるカードを agent ごとに出す", async () => {
    const { deps, asked } = setup({ outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("developer")).toEqual(BASELINE.developer);
    expect(asked.map((card) => card.id).sort()).toEqual(["chief", "developer"]);
    const changes = asked.find((card) => card.id === "developer")?.input.changes as Record<string, unknown>;
    expect(Object.keys(changes).sort()).toEqual(
      ["channels.listen", "channels.post", "checkin", "delegates_to", "merge_repos", "questions_to", "repos", "skills", "tools.banto", "tools.disallow"].sort(),
    );
  });

  it("許したら、すべての欄と出どころを覚え、次からはカードを出さない", async () => {
    const first = setup({ source: "release 2222222" });
    const gate = await DefinitionGate.open(first.deps);
    await gate.review();

    const stored = JSON.parse(await readFile(storePath, "utf8"));
    expect(stored.agents.developer.fields["channels.listen"]).toEqual([{ name: "#work", id: "C000WORK" }]);
    expect(stored.agents.developer.sources["tools.banto"]).toBe("release 2222222");
    expect(first.applied.sort()).toEqual(["chief", "developer"]);

    const second = setup();
    await (await DefinitionGate.open(second.deps)).review();
    expect(second.asked).toEqual([]);
  });

  it("覚えたファイルが壊れていれば、写しを残し、すべての欄を広げる変更として尋ねる", async () => {
    await writeFile(storePath, "{ broken");
    const { deps, asked, warnings } = setup({ outcome: { kind: "expired" } });

    await (await DefinitionGate.open(deps)).review();

    expect(asked).toHaveLength(2);
    expect(warnings.some((message) => message.includes("unreadable"))).toBe(true);
    expect(await readFile(`${storePath}.corrupt`, "utf8")).toBe("{ broken");
  });

  it("定義が既定より狭ければ、カードが通る前から定義の狭い値が効く", async () => {
    const narrow = { ...DEVELOPER, tools: { banto: [], disallow: ["WebFetch"] }, repos: ["example-org/base"] };
    const { deps } = setup({ definitions: { developer: narrow }, outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);

    expect(gate.effective("developer")).toEqual({ tools: { banto: [], disallow: ["WebFetch"] }, repos: ["example-org/base"] });
    expect(gate.allowsRepo("developer", "example-org", "other")).toBe(false);
  });

  it("初回のカードを拒んだあとも、定義の狭い値が効き、既定の広い値には戻らない", async () => {
    const mixed = { ...DEVELOPER, tools: { banto: [], disallow: [] }, repos: ["example-org/*"], skills: ["lint"] };
    const { deps, asked } = setup({ definitions: { developer: mixed }, outcome: { kind: "deny", by: "OWNER" } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(asked.some((card) => card.id === "developer")).toBe(true);
    expect(gate.effective("developer")).toEqual({ tools: { banto: [], disallow: [] }, repos: ["example-org/*"] });
    expect(gate.allowsRepo("developer", "another-org", "base")).toBe(false);
  });

  it("記録が壊れても、定義の狭い値より広くはならない", async () => {
    await writeFile(storePath, "{ broken");
    const narrow = { ...DEVELOPER, repos: ["example-org/base"] };
    const { deps } = setup({ definitions: { developer: narrow }, outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("developer").repos).toEqual(["example-org/base"]);
  });
});

describe("覚えた定義から変わったとき", () => {
  beforeEach(approveAll);

  it("狭める変更は、カードなしで読み込んだときから効く", async () => {
    const narrowed = { ...CHIEF, tools: { banto: ["reply"], disallow: ["WebSearch"] } };
    const { deps, asked } = setup({ definitions: { chief: narrowed } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("chief").tools).toEqual({ banto: ["reply"], disallow: ["WebSearch"] });
    expect(asked).toEqual([]);
  });

  it("広げる変更は、主人が許すまで前の値で動き、カードには変わる欄の前と後だけを出す", async () => {
    const widened = { ...CHIEF, tools: { banto: ["reply", "delegate", "post"], disallow: [] } };
    let decide: (outcome: ApprovalOutcome) => void = () => {};
    const { deps, asked } = setup({ definitions: { chief: widened } });
    deps.ask = async (id, input) => {
      asked.push({ id, input });
      return new Promise((resolve) => (decide = resolve));
    };

    const gate = await DefinitionGate.open(deps);
    const reviewing = gate.review();
    while (asked.length === 0) await Bun.sleep(1);

    expect(gate.effective("chief").tools.banto).toEqual(["reply", "delegate"]);
    expect(asked[0]?.input.changes).toEqual({ "tools.banto": { before: "reply, delegate", after: "reply, delegate, post" } });

    decide({ kind: "allow", by: "OWNER" });
    await reviewing;
    expect(gate.effective("chief").tools.banto).toEqual(["reply", "delegate", "post"]);
  });

  it("チャンネルを足すカードには、名前と引き当てた ID の両方を見せる", async () => {
    const { deps, asked } = setup({ definitions: { developer: { ...DEVELOPER, channels: { listen: ["#work"], post: ["#work", "#more"] } } }, outcome: { kind: "expired" } });

    await (await DefinitionGate.open(deps)).review();

    expect(asked[0]?.input.changes).toEqual({ "channels.post": { before: "#work (C000WORK)", after: "#work (C000WORK), #more (C000MORE)" } });
  });

  it("権限を広げるカードには、頼みをたどって届く agent と、その agent が持たない権限を並べる", async () => {
    const { deps, asked } = setup({ definitions: { developer: { ...DEVELOPER, tools: { banto: ["env_keys"], disallow: [] }, repos: ["*"], checkin: true, skills: ["lint"] } }, outcome: { kind: "expired" } });

    await (await DefinitionGate.open(deps)).review();

    expect(asked[0]?.input.delegators).toEqual(["チーフ（持っていない: skills: lint）"]);
  });

  it("拒まれたら前の値のまま動き、同じ中身では次に立ち上がってもカードを出さない。中身が変われば出し直す", async () => {
    const widened = { ...DEVELOPER, delegatesTo: ["chief"] };
    const denied = setup({ definitions: { developer: widened }, outcome: { kind: "deny", by: "OWNER" } });
    const gate = await DefinitionGate.open(denied.deps);
    await gate.review();
    expect(denied.asked).toHaveLength(1);

    const again = setup({ definitions: { developer: widened } });
    await (await DefinitionGate.open(again.deps)).review();
    expect(again.asked).toEqual([]);

    const changed = setup({ definitions: { developer: { ...widened, skills: ["lint"] } }, outcome: { kind: "expired" } });
    await (await DefinitionGate.open(changed.deps)).review();
    expect(changed.asked).toHaveLength(1);
  });

  it("カードを出したあとに中身が変わっていたら、許しは新しい中身に及ばず、#main に知らせて新しい中身でカードを出し直す", async () => {
    const widened = { ...DEVELOPER, delegatesTo: ["chief"] };
    const changed = { ...widened, skills: ["lint"] };
    const { deps, asked, notices } = setup({ definitions: { developer: widened }, reload: { developer: changed } });

    await (await DefinitionGate.open(deps)).review();

    expect(notices.some((notice) => notice.text.includes("変わっていた"))).toBe(true);
    expect(asked).toHaveLength(2);
    expect(Object.keys(asked[1]?.input.changes as object).sort()).toEqual(["delegates_to", "skills"]);
    const stored = JSON.parse(await readFile(storePath, "utf8"));
    expect(stored.agents.developer.fields.skills).toEqual(["lint"]);
  });

  it("許したあとに定義を読み直せなければ、効かせずに #main に知らせる", async () => {
    const { deps, asked, notices } = setup({ definitions: { developer: { ...DEVELOPER, delegatesTo: ["chief"] } } });
    deps.reload = async () => {
      throw new Error("読めません");
    };

    await (await DefinitionGate.open(deps)).review();

    expect(asked).toHaveLength(1);
    expect(notices.some((notice) => notice.text.includes("読めません"))).toBe(true);
    const stored = JSON.parse(await readFile(storePath, "utf8"));
    expect(stored.agents.developer.fields.delegates_to).toEqual([]);
  });

  it("線を越える欄は断って前の値のまま動き、#main への知らせは同じ中身で一度だけにする", async () => {
    const over = { ...DEVELOPER, tools: { banto: ["env_keys", "deploy"], disallow: [] } };
    const first = setup({ definitions: { developer: over } });

    const gate = await DefinitionGate.open(first.deps);
    await gate.review();

    expect(gate.effective("developer").tools.banto).toEqual(["env_keys"]);
    expect(first.asked).toEqual([]);
    expect(first.notices).toHaveLength(1);
    expect(first.notices[0]?.text).toContain("deploy");

    const second = setup({ definitions: { developer: over } });
    await (await DefinitionGate.open(second.deps)).review();
    expect(second.notices).toEqual([]);
  });

  it("チャンネルを引き当てられないときは、チャンネルの欄だけを断り、ほかの欄は進める", async () => {
    const { deps, notices, asked } = setup({ definitions: { developer: { ...DEVELOPER, delegatesTo: ["chief"] } }, outcome: { kind: "expired" } });
    deps.resolveChannels = async () => {
      throw new Error("missing_scope");
    };

    await (await DefinitionGate.open(deps)).review();

    expect(notices[0]?.text).toContain("missing_scope");
    expect(Object.keys(asked[0]?.input.changes as object)).toEqual(["delegates_to"]);
  });
});

describe("DEFINITION_BASELINE", () => {
  it("一度も許されていないあいだの振る舞いは、リポジトリの定義と同じ（入れた直後の確かめのカードを許しても、振る舞いは変わらない）", () => {
    for (const id of ["chief", "developer"] as const) {
      expect(DEFINITION_BASELINE[id]).toEqual({ tools: AGENT_DEFINITIONS[id].tools, repos: AGENT_DEFINITIONS[id].repos });
    }
  });
});

describe("definitionSource", () => {
  it("デプロイのリリースから動いていれば、リリースの sha を出どころにする", async () => {
    const sha = "a".repeat(40);

    expect(await definitionSource(`/state/releases/${sha}`, async () => "unused")).toBe(`release ${sha}`);
  });

  it("リリースでなければ、checkout のコミットを出どころにし、引けなければそう書く", async () => {
    expect(await definitionSource("/work/banto", async () => "b".repeat(40) + "\n")).toBe(`commit ${"b".repeat(40)}`);
    expect(
      await definitionSource("/work/banto", async () => {
        throw new Error("not a repo");
      }),
    ).toBe("checkout（コミットを引けませんでした）");
  });
});

describe("今の二人の定義を初めて確かめるカード", () => {
  it("カードの入力は、カードで省かずに見せられる長さに収まる", async () => {
    const { INPUT_PREVIEW_LIMIT } = await import("../src/adapters/chat/render");
    const { BANTO_TOOL_LIMITS } = await import("../src/banto-tools");
    const { deps, asked } = setup({ definitions: AGENT_DEFINITIONS, outcome: { kind: "expired" } });
    deps.toolLimits = BANTO_TOOL_LIMITS;
    deps.allowedOrgs = new Set(["example-org"]);
    deps.resolveChannels = async () => (name) => ({ kind: "found", id: `C0${name.toUpperCase().padEnd(9, "X")}` });

    await (await DefinitionGate.open(deps)).review();

    expect(asked).toHaveLength(2);
    for (const card of asked) expect(JSON.stringify(card.input, null, 2).length).toBeLessThanOrEqual(INPUT_PREVIEW_LIMIT);
  });
});
