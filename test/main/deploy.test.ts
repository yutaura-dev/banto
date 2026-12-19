import { describe, expect, it } from "bun:test";
import { createDeployHandler, deployCardInput } from "../../src/main/deploy";
import type { RequestResult } from "../../src/worker/approval-desk";

const HEAD = "a".repeat(40);

type SetupOptions = {
  head?: string;
  result?: RequestResult;
  supervisorChanges?: string[] | Error;
  installFails?: boolean;
};

function setup({ head = HEAD, result = { kind: "granted", id: "a-1" }, supervisorChanges = [], installFails = false }: SetupOptions = {}) {
  const events: string[] = [];
  const started: string[] = [];
  const asked: Record<string, unknown>[] = [];
  const state = { head, result };
  const deploy = createDeployHandler({
    mainHead: async () => state.head,
    startDeploy: async (sha) => {
      events.push("start");
      started.push(sha);
    },
    supervisor: {
      changes: async () => {
        if (supervisorChanges instanceof Error) throw supervisorChanges;
        return supervisorChanges;
      },
      install: async () => {
        events.push("install");
        if (installFails) throw new Error("書き込めませんでした");
        return supervisorChanges instanceof Error ? [] : supervisorChanges;
      },
    },
    requestApproval: async (input) => {
      asked.push(input);
      return state.result;
    },
  });
  return { deploy, started, asked, events, state };
}

describe("createDeployHandler", () => {
  it("origin/main の先頭の sha で、主人の許可があれば、監督役にデプロイを頼む", async () => {
    const { deploy, started, asked } = setup();

    const result = await deploy({ sha: HEAD });

    expect(asked).toEqual([{ sha: HEAD }]);
    expect(started).toEqual([HEAD]);
    expect(result.isError).toBeUndefined();
  });

  it("許可が無ければ、待たずにカードを出したことと、許可が届いたら同じ sha で呼び直すことを返し、デプロイしない", async () => {
    const { deploy, started } = setup({ result: { kind: "asked", id: "a-1" } });

    const result = await deploy({ sha: HEAD });

    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("主人に承認を求めました");
    expect(JSON.stringify(result.content)).toContain("<approval-result>");
    expect(JSON.stringify(result.content)).toContain("同じ sha");
  });

  it("許可のあとに呼び直したとき、main の先頭が動いていれば、許可を使わずに断る", async () => {
    const { deploy, started, asked, state } = setup({ result: { kind: "asked", id: "a-1" } });
    await deploy({ sha: HEAD });
    state.head = "b".repeat(40);
    state.result = { kind: "granted", id: "a-1" };

    const result = await deploy({ sha: HEAD });

    expect(asked).toHaveLength(1);
    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("b".repeat(40));
  });

  it("監督役が変わらないなら、監督役を入れ替えずにデプロイを頼む", async () => {
    const { deploy, events } = setup();

    await deploy({ sha: HEAD });

    expect(events).toEqual(["start"]);
  });

  it("監督役が変わるなら、変わるファイルを添えて主人に尋ね、許可されたら入れ替えてからデプロイを頼む", async () => {
    const { deploy, asked, events } = setup({ supervisorChanges: ["deploy/banto-deploy"] });

    const result = await deploy({ sha: HEAD });

    expect(asked).toEqual([deployCardInput(HEAD, ["deploy/banto-deploy"])]);
    expect(events).toEqual(["install", "start"]);
    expect(JSON.stringify(result.content)).toContain("deploy/banto-deploy");
  });

  it("監督役が変わっても、許可が無ければ入れ替えもデプロイもしない", async () => {
    const { deploy, events } = setup({ supervisorChanges: ["deploy/banto-deploy"], result: { kind: "asked", id: "a-1" } });

    await deploy({ sha: HEAD });

    expect(events).toEqual([]);
  });

  it("監督役の入れ替えに失敗したら、デプロイを始めずに理由を返す", async () => {
    const { deploy, started } = setup({ supervisorChanges: ["deploy/banto-deploy"], installFails: true });

    const result = await deploy({ sha: HEAD });

    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("書き込めませんでした");
  });

  it("監督役が変わるか確かめられなければ、主人に尋ねずに理由を返す", async () => {
    const { deploy, asked, started } = setup({ supervisorChanges: new Error("fetch に失敗") });

    const result = await deploy({ sha: HEAD });

    expect(asked).toEqual([]);
    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("fetch に失敗");
  });

  it("デプロイを頼んだら、終わると <deploy-report> が届くので主人の声かけを待たなくてよいと番頭に返す", async () => {
    const { deploy } = setup();

    const result = await deploy({ sha: HEAD });

    expect(JSON.stringify(result.content)).toContain("<deploy-report>");
  });

  it("承認待ちが上限に達していてカードを出せなかったら、デプロイせずに理由を返す", async () => {
    const { deploy, started } = setup({ result: { kind: "too-many", limit: 20 } });

    const result = await deploy({ sha: HEAD });

    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("20 件");
  });

  it("origin/main の先頭と違う sha は、主人に尋ねずにエラーとして返す", async () => {
    const { deploy, started, asked } = setup();

    const result = await deploy({ sha: "b".repeat(40) });

    expect(asked).toEqual([]);
    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(HEAD);
  });

  it("40 桁の sha でなければ、主人に尋ねずにエラーとして返す", async () => {
    const { deploy, started, asked } = setup();

    const result = await deploy({ sha: "main; rm -rf /" });

    expect(asked).toEqual([]);
    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
  });
});

describe("deployCardInput", () => {
  it("監督役が変わらないなら、カードには sha だけを書く", () => {
    expect(deployCardInput(HEAD, [])).toEqual({ sha: HEAD });
  });

  it("監督役が変わるなら、カードに監督役も入れ替えることと、変わるファイルを書く", () => {
    expect(deployCardInput(HEAD, ["deploy/banto-deploy", "deploy/systemd/banto.service"])).toEqual({
      sha: HEAD,
      supervisor: "監督役も入れ替えます（入れ替える前のものは .prev に残します）",
      supervisorFiles: ["deploy/banto-deploy", "deploy/systemd/banto.service"],
    });
  });
});
