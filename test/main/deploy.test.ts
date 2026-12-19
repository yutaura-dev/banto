import { describe, expect, it } from "bun:test";
import { createDeployHandler, deployCardInput } from "../../src/main/deploy";
import type { ApprovalOutcome } from "../../src/worker/approval";

const HEAD = "a".repeat(40);

type SetupOptions = {
  head?: string;
  outcome?: ApprovalOutcome;
  supervisorChanges?: string[] | Error;
  installFails?: boolean;
};

function setup({ head = HEAD, outcome = { kind: "allow", by: "owner-1" }, supervisorChanges = [], installFails = false }: SetupOptions = {}) {
  const events: string[] = [];
  const started: string[] = [];
  const asked: { sha: string; supervisorChanges: readonly string[] }[] = [];
  const deploy = createDeployHandler({
    mainHead: async () => head,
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
    askOwner: async (sha, supervisorChanges) => {
      asked.push({ sha, supervisorChanges });
      return outcome;
    },
  });
  return { deploy, started, asked, events };
}

describe("createDeployHandler", () => {
  it("origin/main の先頭の sha で、主人が許可したら、監督役にデプロイを頼む", async () => {
    const { deploy, started, asked } = setup();

    const result = await deploy({ sha: HEAD });

    expect(asked).toEqual([{ sha: HEAD, supervisorChanges: [] }]);
    expect(started).toEqual([HEAD]);
    expect(result.isError).toBeUndefined();
  });

  it("監督役が変わらないなら、監督役を入れ替えずにデプロイを頼む", async () => {
    const { deploy, events } = setup();

    await deploy({ sha: HEAD });

    expect(events).toEqual(["start"]);
  });

  it("監督役が変わるなら、変わるファイルを添えて主人に尋ね、許可されたら入れ替えてからデプロイを頼む", async () => {
    const { deploy, asked, events } = setup({ supervisorChanges: ["deploy/banto-deploy"] });

    const result = await deploy({ sha: HEAD });

    expect(asked).toEqual([{ sha: HEAD, supervisorChanges: ["deploy/banto-deploy"] }]);
    expect(events).toEqual(["install", "start"]);
    expect(JSON.stringify(result.content)).toContain("deploy/banto-deploy");
  });

  it("監督役が変わっても、主人が断ったら入れ替えもデプロイもしない", async () => {
    const { deploy, events } = setup({ supervisorChanges: ["deploy/banto-deploy"], outcome: { kind: "deny", by: "owner-1" } });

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

  it("デプロイを頼んだら、終わると <deploy-report> が届くので主人の声かけを待たなくてよいとチーフに返す", async () => {
    const { deploy } = setup();

    const result = await deploy({ sha: HEAD });

    expect(JSON.stringify(result.content)).toContain("<deploy-report>");
  });

  it("主人が断ったら、デプロイせずに断られたことを返す", async () => {
    const { deploy, started } = setup({ outcome: { kind: "deny", by: "owner-1" } });

    const result = await deploy({ sha: HEAD });

    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("主人が拒否しました");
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
