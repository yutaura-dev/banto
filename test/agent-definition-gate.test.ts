import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition, AgentId } from "../src/agent-definition";
import { AppliedDefinitionStore, DEFINITION_BASELINE, DEFINITION_MINIMUM, DefinitionGate, definitionSource, type DefinitionGateDeps, type EffectiveFields } from "../src/agent-definition-gate";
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

const MINIMUM: Record<AgentId, EffectiveFields> = {
  chief: { tools: { banto: ["reply"], disallow: [] }, repos: [] },
  developer: { tools: { banto: [], disallow: [] }, repos: [] },
};

const CHANNELS: Record<string, ReturnType<ChannelLookup>> = {
  talk: { kind: "found", id: "C000TALK" },
  work: { kind: "found", id: "C000WORK" },
  more: { kind: "found", id: "C000MORE" },
};

type Asked = { id: AgentId; input: Record<string, unknown> };

let dir: string;
let storePath: string;
let markerPath: string;
let noticeWindow: { hash: string; at: number } | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "definition-gate-"));
  storePath = join(dir, "agent-definitions-applied.json");
  markerPath = join(dir, "agent-definitions-written.json");
  noticeWindow = undefined;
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
    minimum: MINIMUM,
    toolLimits: { chief: ["reply", "post", "delegate"], developer: ["env_keys"] },
    allowedOrgs: new Set(["example-org"]),
    managementChannelIds: new Set(),
    resolveChannels: async () => (name) => CHANNELS[name] ?? { kind: "missing" },
    store: new AppliedDefinitionStore(storePath, markerPath, (message) => warnings.push(message), { retryDelayMs: 0 }),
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
    noticeWindow: {
      read: async () => noticeWindow,
      write: async (value) => void (noticeWindow = value),
    },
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
    expect(warnings.some((message) => message.includes("broken"))).toBe(true);
    const copies = (await readdir(dir)).filter((name) => name.startsWith("agent-definitions-applied.json.corrupt-"));
    expect(copies).toHaveLength(1);
    expect(await readFile(join(dir, copies[0] ?? ""), "utf8")).toBe("{ broken");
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

  it("記録が壊れたら、最低限の値と定義の狭いほうで動き、定義の値より広くはならない", async () => {
    await writeFile(storePath, "{ broken");
    const narrow = { ...DEVELOPER, repos: ["example-org/base"] };
    const { deps } = setup({ definitions: { developer: narrow }, outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("developer").repos).toEqual([]);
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

  it("線を越える値が混じって断った欄も、線の内側の値で狭めて動く", async () => {
    const mixed = { ...CHIEF, tools: { banto: ["reply", "deploy"], disallow: [] } };
    const { deps } = setup({ definitions: { chief: mixed }, outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("chief").tools.banto).toEqual(["reply"]);
  });

  it("許可リストの外の org が混じって断った repos も、線の内側の値で狭めて動く", async () => {
    const mixed = { ...DEVELOPER, repos: ["example-org/base", "other-org/tool"] };
    const { deps } = setup({ definitions: { developer: mixed }, outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("developer").repos).toEqual(["example-org/base"]);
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

    expect(notices[0]?.text).toContain("missingscope");
    expect(Object.keys(asked[0]?.input.changes as object)).toEqual(["delegates_to"]);
  });
});

describe("DEFINITION_BASELINE", () => {
  it("一度も許されていないあいだの振る舞いは、リポジトリの定義と同じ（入れた直後の確かめのカードを許しても、振る舞いは変わらない）", () => {
    for (const id of ["chief", "developer"] as const) {
      expect(DEFINITION_BASELINE[id]).toEqual({ tools: AGENT_DEFINITIONS[id].tools, repos: AGENT_DEFINITIONS[id].repos });
    }
  });

  it("段 1 の値に固定し、道具の上限を広げても初回の既定は広がらない", () => {
    expect(DEFINITION_BASELINE).toEqual({
      chief: {
        tools: { banto: ["reply", "post", "post_image", "delegate", "continue", "answer", "settings", "change_settings", "deploy", "nixos_switch"], disallow: [] },
        repos: [],
      },
      developer: { tools: { banto: ["env_keys"], disallow: [] }, repos: ["*"] },
    });
  });
});

describe("DEFINITION_MINIMUM", () => {
  it("記録が壊れた・読めないあいだの値は、チーフは話す・答えるだけ、担当は道具もリポジトリも無し", () => {
    expect(DEFINITION_MINIMUM).toEqual({
      chief: { tools: { banto: ["reply", "post", "answer"], disallow: [] }, repos: [] },
      developer: { tools: { banto: [], disallow: [] }, repos: [] },
    });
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

describe("記録の読み書きが失敗したとき", () => {
  const NARROW = { ...DEVELOPER, repos: ["example-org/base"] };
  const WIDENED = { ...DEVELOPER, repos: ["*"] };

  /** 狭い値を覚えさせ、定義で広げるカードを拒んだ状態にする */
  async function deniedAfterNarrow(): Promise<void> {
    const first = setup({ definitions: { developer: NARROW } });
    await (await DefinitionGate.open(first.deps)).review();
    const denied = setup({ definitions: { developer: WIDENED }, outcome: { kind: "deny", by: "OWNER" } });
    const gate = await DefinitionGate.open(denied.deps);
    await gate.review();
    expect(gate.effective("developer").repos).toEqual(["example-org/base"]);
  }

  it("拒んだあとに記録が消えても、記録より広くならず、#main に知らせる", async () => {
    await deniedAfterNarrow();
    await rm(storePath);
    const { deps, notices } = setup({ definitions: { developer: WIDENED }, outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("developer").repos).toEqual([]);
    expect(gate.reposUncertain("developer")).toBe(true);
    expect(notices.some((notice) => notice.text.includes("記録"))).toBe(true);
  });

  it("拒んだあとに記録が壊れても、記録より広くならない", async () => {
    await deniedAfterNarrow();
    await writeFile(storePath, "{ broken");
    const { deps } = setup({ definitions: { developer: WIDENED }, outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("developer").repos).toEqual([]);
  });

  it("同じ版の記録で欄の形が誤っていれば、壊れた扱いにする", async () => {
    await deniedAfterNarrow();
    const stored = JSON.parse(await readFile(storePath, "utf8"));
    stored.agents.developer.fields.repos = 42;
    await writeFile(storePath, JSON.stringify(stored));
    const { deps } = setup({ definitions: { developer: WIDENED }, outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);

    expect(gate.effective("developer").repos).toEqual([]);
  });

  it("拒んだあとに記録が読めなければ、記録より広くならず、カードも出さず、記録を上書きしない", async () => {
    await deniedAfterNarrow();
    await rm(storePath);
    await mkdir(storePath);
    const { deps, asked, notices } = setup({ definitions: { developer: WIDENED } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("developer").repos).toEqual([]);
    expect(asked).toEqual([]);
    expect(notices.some((notice) => notice.text.includes("読めない"))).toBe(true);
    expect(await readdir(storePath)).toEqual([]);
  });

  it("壊れたあとに片方の agent だけ許して記録し直しても、まだ許していない agent は初回の値に戻らない", async () => {
    await writeFile(markerPath, JSON.stringify({ written: true }));
    const partly = setup({ outcome: (id) => (id === "chief" ? { kind: "allow", by: "OWNER" } : { kind: "expired" }) });
    await (await DefinitionGate.open(partly.deps)).review();

    const { deps } = setup({ outcome: { kind: "expired" } });
    const gate = await DefinitionGate.open(deps);

    expect(gate.effective("developer").repos).toEqual([]);
    expect(gate.reposUncertain("developer")).toBe(true);
  });

  it("壊れた記録の写しは、新しいものから数個だけ残す", async () => {
    for (let round = 0; round < 5; round++) {
      await writeFile(storePath, `{ broken ${round}`);
      let tick = round * 10;
      const { deps } = setup({ outcome: { kind: "expired" } });
      deps.store = new AppliedDefinitionStore(storePath, markerPath, () => {}, { retryDelayMs: 0, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)) });
      await DefinitionGate.open(deps);
    }

    const copies = (await readdir(dir)).filter((name) => name.includes(".corrupt-")).sort();
    expect(copies).toHaveLength(3);
    expect(await readFile(join(dir, copies[2] ?? ""), "utf8")).toBe("{ broken 4");
  });

  it("初めて書くときは、記録より先に書いた印を残す", async () => {
    await approveAll();

    expect(JSON.parse(await readFile(markerPath, "utf8"))).toMatchObject({ written: true });
  });

  it("二つの agent を同時に許しても、両方が記録に残る", async () => {
    const { deps } = setup();
    deps.reload = async (id) => {
      await Bun.sleep(id === "chief" ? 5 : 0);
      return deps.definitions[id];
    };

    await (await DefinitionGate.open(deps)).review();

    const stored = JSON.parse(await readFile(storePath, "utf8"));
    expect(Object.keys(stored.agents).sort()).toEqual(["chief", "developer"]);
  });

  it("許された変更を記録できなければ、効かせず、#main に知らせ、onApplied を呼ばない", async () => {
    await mkdir(`${storePath}.tmp`);
    const { deps, notices, applied } = setup({ definitions: { developer: NARROW } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(applied).toEqual([]);
    expect(notices.some((notice) => notice.text.includes("記録できず"))).toBe(true);
    expect(gate.effective("developer").repos).toEqual(["example-org/base"]);
  });

  it("新しい版の記録は読み取り専用で読み、読めない欄だけを最低限の値と定義の狭いほうで動かす", async () => {
    const newer = {
      version: 99,
      agents: { developer: { fields: { repos: ["example-org/base"], "tools.banto": { future: true } }, sources: {} } },
      denied: {},
      noticed: {},
    };
    await writeFile(markerPath, JSON.stringify({ written: true }));
    await writeFile(storePath, JSON.stringify(newer));
    const { deps, asked } = setup({ definitions: { developer: WIDENED } });

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("developer")).toEqual({ tools: { banto: [], disallow: [] }, repos: ["example-org/base"] });
    expect(asked).toEqual([]);
    expect(JSON.parse(await readFile(storePath, "utf8"))).toEqual(newer);
  });

  it("チャンネルの引き当てが締め切りまでに終わらなければ、失敗として扱い、ほかの欄は進める", async () => {
    await approveAll();
    const { deps, notices, asked } = setup({ definitions: { developer: { ...DEVELOPER, delegatesTo: ["chief"] } }, outcome: { kind: "expired" } });
    deps.resolveTimeoutMs = 5;
    deps.resolveChannels = () => new Promise(() => {});

    await (await DefinitionGate.open(deps)).review();

    expect(notices.some((notice) => notice.text.includes("終わりませんでした"))).toBe(true);
    expect(Object.keys(asked.find((card) => card.id === "developer")?.input.changes as object)).toEqual(["delegates_to"]);
  });

  it("引き当てがいつも失敗するとき（scope が無いなど）も、カードと同じ中身ならチャンネルのほかの欄を許して記録する", async () => {
    await approveAll();
    const { deps, asked, applied } = setup({ definitions: { developer: { ...DEVELOPER, delegatesTo: ["chief"] } } });
    deps.resolveChannels = async () => {
      throw new Error("missing_scope");
    };

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(asked.filter((card) => card.id === "developer")).toHaveLength(1);
    expect(applied).toContain("developer");
    const stored = JSON.parse(await readFile(storePath, "utf8"));
    expect(stored.agents.developer.fields.delegates_to).toEqual(["chief"]);
    expect(stored.agents.developer.fields["channels.listen"]).toEqual([{ name: "#work", id: "C000WORK" }]);

    const again = setup({ definitions: { developer: { ...DEVELOPER, delegatesTo: ["chief"] } } });
    again.deps.resolveChannels = deps.resolveChannels;
    await (await DefinitionGate.open(again.deps)).review();
    expect(again.asked).toEqual([]);
  });

  it("許したあとにチャンネルを引き当てられなければ、出し直さず、引き当てられなかったと知らせて効かせない", async () => {
    const { deps, asked, notices, applied } = setup({ definitions: { developer: { ...DEVELOPER, delegatesTo: ["chief"] } } });
    let calls = 0;
    deps.resolveChannels = async () => {
      calls++;
      if (calls > 1) throw new Error("timeout");
      return (name) => CHANNELS[name] ?? { kind: "missing" };
    };

    await (await DefinitionGate.open(deps)).review();

    expect(asked.filter((card) => card.id === "developer")).toHaveLength(1);
    expect(notices.some((notice) => notice.text.includes("引き当てられず"))).toBe(true);
    expect(applied).not.toContain("developer");
  });
});

describe("知らせの文の無害化", () => {
  it("名前に Slack の書式やメンションがあっても、知らせの本文では記号を外す", async () => {
    const tricky = { ...DEVELOPER, persona: { ...PERSONA, name: "[x](https://example.com) <!channel>" }, tools: { banto: ["env_keys", "deploy"], disallow: [] } };
    const { deps, notices } = setup({ definitions: { developer: tricky } });

    await (await DefinitionGate.open(deps)).review();

    expect(notices[0]?.text).not.toContain("<!channel>");
    expect(notices[0]?.text).not.toContain("](");
  });
});

describe("allowsRepo", () => {
  it("org が許可リストから外れていれば、repos に入っていても断る", async () => {
    const { deps } = setup();
    deps.allowedOrgs = new Set(["other-org"]);

    const gate = await DefinitionGate.open(deps);

    expect(gate.allowsRepo("developer", "example-org", "base")).toBe(false);
  });
});

describe("劣化したまま黙らない（記録が壊れたあと）", () => {
  const NARROW = { ...DEVELOPER, repos: ["example-org/base"] };
  const WIDENED = { ...DEVELOPER, repos: ["*"] };
  const HOUR = 60 * 60 * 1000;

  async function corruptAfterDeny(): Promise<void> {
    const first = setup({ definitions: { developer: NARROW } });
    await (await DefinitionGate.open(first.deps)).review();
    const denied = setup({ definitions: { developer: WIDENED }, outcome: { kind: "deny", by: "OWNER" } });
    await (await DefinitionGate.open(denied.deps)).review();
    await writeFile(storePath, "{ broken");
  }

  it("記録の無い欄で最低限の値に倒れていれば、以前拒んだ中身でもカードを出し直し、変更前には今動いている値を出す", async () => {
    await corruptAfterDeny();
    const again = setup({ definitions: { developer: WIDENED }, outcome: { kind: "deny", by: "OWNER" } });
    again.deps.now = () => 0;
    await (await DefinitionGate.open(again.deps)).review();
    const { deps, asked } = setup({ definitions: { developer: WIDENED }, outcome: { kind: "expired" } });
    deps.now = () => 25 * HOUR;

    await (await DefinitionGate.open(deps)).review();

    const card = asked.find((item) => item.id === "developer");
    expect(card?.input.note).toContain("以前拒んだ");
    expect((card?.input.changes as Record<string, { before: string }>).repos?.before).toBe("（なし）");
    expect((card?.input.changes as Record<string, { before: string }>)["tools.banto"]?.before).toBe("（なし）");
  });

  it("拒んだ中身の出し直しと劣化の知らせは、24 時間に一度までにする", async () => {
    await corruptAfterDeny();
    const first = setup({ definitions: { developer: WIDENED }, outcome: { kind: "deny", by: "OWNER" } });
    first.deps.now = () => 0;
    await (await DefinitionGate.open(first.deps)).review();
    expect(first.notices.some((notice) => notice.text.includes("担当") && notice.text.includes("repos"))).toBe(true);

    const soon = setup({ definitions: { developer: WIDENED }, outcome: { kind: "deny", by: "OWNER" } });
    soon.deps.now = () => 23 * HOUR;
    await (await DefinitionGate.open(soon.deps)).review();
    expect(soon.asked.filter((card) => card.id === "developer")).toEqual([]);
    expect(soon.notices.filter((notice) => notice.text.includes("最低限の値"))).toEqual([]);

    const later = setup({ definitions: { developer: WIDENED }, outcome: { kind: "expired" } });
    later.deps.now = () => 25 * HOUR;
    await (await DefinitionGate.open(later.deps)).review();
    expect(later.asked.filter((card) => card.id === "developer")).toHaveLength(1);
    expect(later.notices.some((notice) => notice.text.includes("最低限の値"))).toBe(true);
  });

  async function denyAfterCorruption(): Promise<void> {
    await corruptAfterDeny();
    const again = setup({ definitions: { developer: WIDENED }, outcome: { kind: "deny", by: "OWNER" } });
    again.deps.now = () => 0;
    await (await DefinitionGate.open(again.deps)).review();
  }

  it("出し直したカードが banto の停止で取り消されたら、24 時間を待たずに次の起動でまた出す", async () => {
    await denyAfterCorruption();
    const cancelled = setup({ definitions: { developer: WIDENED }, outcome: { kind: "cancelled" } });
    cancelled.deps.now = () => 25 * HOUR;
    await (await DefinitionGate.open(cancelled.deps)).review();

    const next = setup({ definitions: { developer: WIDENED }, outcome: { kind: "expired" } });
    next.deps.now = () => 26 * HOUR;
    await (await DefinitionGate.open(next.deps)).review();

    expect(cancelled.asked.filter((card) => card.id === "developer")).toHaveLength(1);
    expect(next.asked.filter((card) => card.id === "developer")).toHaveLength(1);
  });

  it("出し直したカードが期限切れになったら、24 時間は出し直さない", async () => {
    await denyAfterCorruption();
    const expired = setup({ definitions: { developer: WIDENED }, outcome: { kind: "expired" } });
    expired.deps.now = () => 25 * HOUR;
    await (await DefinitionGate.open(expired.deps)).review();

    const soon = setup({ definitions: { developer: WIDENED }, outcome: { kind: "expired" } });
    soon.deps.now = () => 48 * HOUR;
    await (await DefinitionGate.open(soon.deps)).review();

    expect(expired.asked.filter((card) => card.id === "developer")).toHaveLength(1);
    expect(soon.asked.filter((card) => card.id === "developer")).toEqual([]);
  });

  it("出し直すカードには、狭い値で許したいときは先に agent.md を狭めればよいと書き添える", async () => {
    await denyAfterCorruption();
    const { deps, asked } = setup({ definitions: { developer: WIDENED }, outcome: { kind: "expired" } });
    deps.now = () => 25 * HOUR;

    await (await DefinitionGate.open(deps)).review();

    expect(asked.find((card) => card.id === "developer")?.input.note).toContain("先に agent.md を狭め");
  });

  it("壊れた記録で立ち上がっても、知らせた時刻を残すためだけに記録を書き直さない", async () => {
    await writeFile(storePath, "{ broken");
    const { deps, notices } = setup({ outcome: { kind: "expired" } });

    await (await DefinitionGate.open(deps)).review();

    expect(notices.some((notice) => notice.text.includes("壊れていた"))).toBe(true);
    expect(await readFile(storePath, "utf8")).toBe("{ broken");
  });

  it("知らせを抑える窓の時刻が今より先なら、書き換えられた値として退けて知らせる", async () => {
    await writeFile(storePath, "{ broken");
    const first = setup({ outcome: { kind: "expired" } });
    first.deps.now = () => 0;
    await (await DefinitionGate.open(first.deps)).review();
    noticeWindow = { hash: noticeWindow?.hash ?? "", at: 100 * 60 * 60 * 1000 };
    const second = setup({ outcome: { kind: "expired" } });
    second.deps.now = () => 60 * 60 * 1000;

    await (await DefinitionGate.open(second.deps)).review();

    expect(second.notices.some((notice) => notice.text.includes("壊れていた"))).toBe(true);
  });

  it("知らせを抑える窓を置けないときは、立ち上がるたびに知らせる", async () => {
    await writeFile(storePath, "{ broken");
    const first = setup({ outcome: { kind: "expired" } });
    first.deps.noticeWindow = undefined;
    await (await DefinitionGate.open(first.deps)).review();
    const second = setup({ outcome: { kind: "expired" } });
    second.deps.noticeWindow = undefined;
    await (await DefinitionGate.open(second.deps)).review();

    expect(second.notices.some((notice) => notice.text.includes("壊れていた"))).toBe(true);
  });

  it("劣化していないときに拒んだ中身は、これまでどおり出し直さない", async () => {
    const widened = { ...DEVELOPER, delegatesTo: ["chief"] };
    await approveAll();
    const denied = setup({ definitions: { developer: widened }, outcome: { kind: "deny", by: "OWNER" } });
    await (await DefinitionGate.open(denied.deps)).review();

    const later = setup({ definitions: { developer: widened } });
    later.deps.now = () => 100 * HOUR;
    await (await DefinitionGate.open(later.deps)).review();

    expect(later.asked).toEqual([]);
  });
});

describe("新しい版の記録の読めない欄", () => {
  async function writeNewer(agents: unknown): Promise<string> {
    const text = JSON.stringify({ version: 99, agents, denied: {}, noticed: {} });
    await writeFile(markerPath, JSON.stringify({ written: true }));
    await writeFile(storePath, text);
    return text;
  }

  it("既知の欄の形が誤っていれば、その欄は最低限の値と定義の狭いほうで動き、repos なら担当の run を保留する", async () => {
    const text = await writeNewer({ developer: { fields: { repos: 42, "tools.banto": ["env_keys"] }, sources: {} } });
    const { deps, notices } = setup();

    const gate = await DefinitionGate.open(deps);
    await gate.review();

    expect(gate.effective("developer")).toEqual({ tools: { banto: ["env_keys"], disallow: [] }, repos: [] });
    expect(gate.reposUncertain("developer")).toBe(true);
    expect(await readFile(storePath, "utf8")).toBe(text);
    expect((await readdir(dir)).some((name) => name.includes(".corrupt-"))).toBe(true);
    expect(notices.some((notice) => notice.text.includes("新しい版"))).toBe(true);
    expect(notices.some((notice) => notice.text.includes("記録し直し"))).toBe(false);
  });

  it("読み取り専用のあいだも、同じ劣化の知らせは 24 時間に一度までにする", async () => {
    await writeNewer({ developer: { fields: { repos: 42 }, sources: {} } });
    const first = setup();
    first.deps.now = () => 0;
    await (await DefinitionGate.open(first.deps)).review();
    const soon = setup();
    soon.deps.now = () => 60 * 60 * 1000;
    await (await DefinitionGate.open(soon.deps)).review();

    expect(first.notices.some((notice) => notice.text.includes("新しい版"))).toBe(true);
    expect(soon.notices.filter((notice) => notice.text.includes("新しい版"))).toEqual([]);
  });

  it("afterCorruption が読めない形なら、壊れたあとの記録として最低限の値に倒す", async () => {
    await writeFile(markerPath, JSON.stringify({ written: true }));
    await writeFile(storePath, JSON.stringify({ version: 99, agents: {}, denied: {}, noticed: {}, afterCorruption: "maybe" }));
    const { deps } = setup({ outcome: { kind: "expired" } });

    const gate = await DefinitionGate.open(deps);

    expect(gate.effective("developer").repos).toEqual([]);
  });

  it("agents の形が誤っていれば、すべての agent のすべての欄を落とした扱いにする", async () => {
    await writeNewer("not-an-object");
    const { deps } = setup();

    const gate = await DefinitionGate.open(deps);

    expect(gate.effective("developer")).toEqual(MINIMUM.developer);
    expect(gate.effective("chief").tools.banto).toEqual(["reply"]);
  });

  it("新しい版で欄を落としていなければ、記録の無い欄はこれまでどおり段 1 の値と定義の狭いほうで動く", async () => {
    await writeNewer({ developer: { fields: { repos: ["example-org/base"] }, sources: {} } });
    const { deps } = setup();

    const gate = await DefinitionGate.open(deps);

    expect(gate.effective("developer").tools.banto).toEqual(["env_keys"]);
    expect(gate.reposUncertain("developer")).toBe(false);
  });
});

describe("AppliedDefinitionStore.probe", () => {
  it("書かずに分類だけを返し、写しも作らず、読み込んだ状態も変えない", async () => {
    await approveAll();
    await rm(storePath);
    await mkdir(storePath);
    const store = new AppliedDefinitionStore(storePath, markerPath, () => {}, { retryDelayMs: 0 });
    expect((await store.load()).kind).toBe("unreadable");

    expect(await store.probe()).toBe("unreadable");
    await rm(storePath, { recursive: true });
    expect(await store.probe()).toBe("corrupt");
    await writeFile(storePath, "{ broken");
    expect(await store.probe()).toBe("corrupt");
    await writeFile(storePath, JSON.stringify({ version: 1, agents: {}, denied: {}, noticed: {} }));
    expect(await store.probe()).toBe("ok");
    await rm(markerPath);
    await rm(storePath);
    expect(await store.probe()).toBe("fresh");

    expect((await store.load()).kind).toBe("unreadable");
    expect((await readdir(dir)).some((name) => name.includes(".corrupt-"))).toBe(false);
  });
});
