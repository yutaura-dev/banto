import { describe, expect, it } from "bun:test";
import type { AgentDefinition } from "../src/agent-definition";
import { inspectDefinition, narrowerRepos, planChanges, reachableDelegators, repoAllowed, widens, type ChannelLookup, type LineContext } from "../src/agent-definition-policy";

const PERSONA = { name: "作り物の将", iconEmoji: ":fake-general:", character: "落ち着いて話す。" };

function definition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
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
    ...overrides,
  };
}

const CHANNELS: Record<string, ReturnType<ChannelLookup>> = {
  work: { kind: "found", id: "C000WORK" },
  talk: { kind: "found", id: "C000TALK" },
  admin: { kind: "found", id: "C000ADMIN" },
  outside: { kind: "not-member", id: "C000OUT" },
};

function context(overrides: Partial<LineContext> = {}): LineContext {
  return {
    toolLimit: ["env_keys"],
    allowedOrgs: new Set(["example-org"]),
    agentIds: ["chief", "developer"],
    managementChannelIds: new Set(["C000ADMIN"]),
    channels: (name) => CHANNELS[name] ?? { kind: "missing" },
    ...overrides,
  };
}

describe("inspectDefinition（基盤が守る線の検査）", () => {
  it("線を越えない定義は、チャンネルを ID に引き当てて、すべての欄を返す", () => {
    const result = inspectDefinition(definition(), context());

    expect(result.rejected).toEqual({});
    expect(result.fields).toEqual({
      "tools.banto": ["env_keys"],
      "tools.disallow": [],
      "channels.listen": [{ name: "#work", id: "C000WORK" }],
      "channels.post": [{ name: "#work", id: "C000WORK" }],
      checkin: true,
      repos: ["*"],
      merge_repos: [],
      delegates_to: [],
      questions_to: "requester",
      skills: [],
    });
  });

  it("道具の上限を超える道具があれば、tools.banto の欄を断る", () => {
    const result = inspectDefinition(definition({ tools: { banto: ["env_keys", "deploy"], disallow: [] } }), context());

    expect(result.fields["tools.banto"]).toBeUndefined();
    expect(result.rejected["tools.banto"]).toContain("deploy");
  });

  it("env の許可リストより広い repos は断る", () => {
    const result = inspectDefinition(definition({ repos: ["example-org/*", "other-org/tool"] }), context());

    expect(result.fields.repos).toBeUndefined();
    expect(result.rejected.repos).toContain("other-org/tool");
  });

  it("断った tools.banto と repos でも、線の内側の値を withinLine に残す", () => {
    const result = inspectDefinition(definition({ tools: { banto: ["env_keys", "deploy"], disallow: [] }, repos: ["example-org/*", "other-org/tool", "example-org"] }), context());

    expect(result.withinLine).toEqual({ "tools.banto": ["env_keys"], repos: ["example-org/*"] });
  });

  it("許可リストの org のリポジトリと、* は通す（大文字小文字は問わない）", () => {
    const result = inspectDefinition(definition({ repos: ["Example-Org/tool", "example-org/*", "*"] }), context());

    expect(result.rejected.repos).toBeUndefined();
  });

  it("形の合わない repos は断る", () => {
    const result = inspectDefinition(definition({ repos: ["example-org"] }), context());

    expect(result.rejected.repos).toContain("example-org");
  });

  it("引き当てられないチャンネル名と、app が入っていないチャンネルは断る", () => {
    const result = inspectDefinition(definition({ channels: { listen: ["#nowhere"], post: ["#outside"] } }), context());

    expect(result.rejected["channels.listen"]).toContain("#nowhere");
    expect(result.rejected["channels.post"]).toContain("#outside");
    expect(result.fields["channels.listen"]).toBeUndefined();
  });

  it("管理用の app のチャンネルは選べない", () => {
    const result = inspectDefinition(definition({ channels: { listen: ["#work"], post: ["#admin"] } }), context());

    expect(result.rejected["channels.post"]).toContain("#admin");
    expect(result.fields["channels.listen"]).toEqual([{ name: "#work", id: "C000WORK" }]);
  });

  it("チャンネルを引き当てられなかった（Slack に聞けなかった）ときは、チャンネルの欄を理由つきで断る", () => {
    const result = inspectDefinition(definition(), context({ channels: { error: "missing_scope" } }));

    expect(result.rejected["channels.listen"]).toContain("missing_scope");
    expect(result.rejected["channels.post"]).toContain("missing_scope");
  });

  it("チャンネルを引かないとき（Slack につながる前）は、チャンネルの欄を断らずに外す", () => {
    const result = inspectDefinition(definition(), context({ channels: undefined }));

    expect(result.rejected).toEqual({});
    expect(result.fields["channels.listen"]).toBeUndefined();
    expect(result.fields["tools.banto"]).toEqual(["env_keys"]);
  });

  it("知らない agent と自分自身には頼めない", () => {
    expect(inspectDefinition(definition({ delegatesTo: ["stranger"] }), context()).rejected.delegates_to).toContain("stranger");
    expect(inspectDefinition(definition({ delegatesTo: ["developer"] }), context()).rejected.delegates_to).toContain("developer");
    expect(inspectDefinition(definition({ delegatesTo: ["chief"] }), context()).rejected.delegates_to).toBeUndefined();
  });

  it("相談の返し先は requester・owner・ほかの agent の id のどれか", () => {
    expect(inspectDefinition(definition({ questionsTo: "owner" }), context()).rejected.questions_to).toBeUndefined();
    expect(inspectDefinition(definition({ questionsTo: "chief" }), context()).rejected.questions_to).toBeUndefined();
    expect(inspectDefinition(definition({ questionsTo: "stranger" }), context()).rejected.questions_to).toContain("stranger");
  });
});

describe("widens（権限を広げる変更か）", () => {
  it("覚えた値が無い欄は、どれも広げる変更", () => {
    expect(widens("tools.banto", undefined, [])).toBe(true);
    expect(widens("checkin", undefined, false)).toBe(true);
  });

  it("道具・頼める相手・skill は、足すと広げる、減らすと狭める", () => {
    expect(widens("tools.banto", ["a"], ["a", "b"])).toBe(true);
    expect(widens("tools.banto", ["a", "b"], ["a"])).toBe(false);
    expect(widens("delegates_to", [], ["chief"])).toBe(true);
    expect(widens("skills", ["s"], [])).toBe(false);
  });

  it("外す道具は、戻す（並びから除く）と広げる、足すと狭める", () => {
    expect(widens("tools.disallow", ["WebSearch"], [])).toBe(true);
    expect(widens("tools.disallow", [], ["WebSearch"])).toBe(false);
  });

  it("チャンネルは ID で比べ、名前だけが変わっても広げない", () => {
    expect(widens("channels.post", [{ name: "#work", id: "C1" }], [{ name: "#renamed", id: "C1" }])).toBe(false);
    expect(widens("channels.post", [{ name: "#work", id: "C1" }], [{ name: "#work", id: "C2" }])).toBe(true);
  });

  it("checkin は false から true にするときだけ広げる", () => {
    expect(widens("checkin", false, true)).toBe(true);
    expect(widens("checkin", true, false)).toBe(false);
  });

  it("repos は、前の並びで覆えないものが入ると広げる", () => {
    expect(widens("repos", ["*"], ["example-org/tool"])).toBe(false);
    expect(widens("repos", ["example-org/*"], ["example-org/tool"])).toBe(false);
    expect(widens("repos", ["example-org/tool"], ["example-org/*"])).toBe(true);
    expect(widens("repos", ["example-org/*"], ["*"])).toBe(true);
    expect(widens("merge_repos", [], ["example-org/tool"])).toBe(true);
  });

  it("相談の返し先は、変えるだけで広げる変更", () => {
    expect(widens("questions_to", "owner", "requester")).toBe(true);
    expect(widens("questions_to", "owner", "owner")).toBe(false);
  });
});

describe("planChanges", () => {
  it("覚えた定義が無いときは、すべての欄を尋ねる", () => {
    const plan = planChanges(undefined, { "tools.banto": ["a"], checkin: false });

    expect(plan.apply).toEqual({});
    expect(plan.ask).toEqual({ "tools.banto": ["a"], checkin: false });
  });

  it("狭める欄と変わらない欄はすぐ効かせ、広げる欄だけを尋ねる", () => {
    const plan = planChanges({ "tools.banto": ["a", "b"], repos: ["x/y"], checkin: false }, { "tools.banto": ["a"], repos: ["x/*"], checkin: false });

    expect(plan.apply).toEqual({ "tools.banto": ["a"], checkin: false });
    expect(plan.ask).toEqual({ repos: ["x/*"] });
  });
});

describe("repoAllowed", () => {
  it("* と org/* と org/repo で当て、大文字小文字は問わない", () => {
    expect(repoAllowed(["*"], "any", "thing")).toBe(true);
    expect(repoAllowed(["example-org/*"], "Example-Org", "tool")).toBe(true);
    expect(repoAllowed(["example-org/tool"], "example-org", "TOOL")).toBe(true);
    expect(repoAllowed(["example-org/tool"], "example-org", "other")).toBe(false);
    expect(repoAllowed([], "example-org", "tool")).toBe(false);
  });
});

describe("narrowerRepos", () => {
  it("両方がともに許すリポジトリだけを許す形を返す", () => {
    expect(narrowerRepos(["*"], ["example-org/*"])).toEqual(["example-org/*"]);
    expect(narrowerRepos(["example-org/*"], ["example-org/base", "other-org/*"])).toEqual(["example-org/base"]);
    expect(narrowerRepos(["example-org/base"], [])).toEqual([]);
  });
});

describe("reachableDelegators", () => {
  it("頼みをたどって届く agent を、すべて並べる", () => {
    const graph = { a: ["b"], b: ["c"], c: [], d: ["a"] };

    expect(reachableDelegators("c", graph).sort()).toEqual(["a", "b", "d"]);
  });

  it("頼み合いが循環しても止まり、自分は並べない", () => {
    expect(reachableDelegators("a", { a: ["b"], b: ["a"] })).toEqual(["b"]);
  });
});
