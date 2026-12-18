import { describe, expect, it } from "bun:test";
import { createDeployHandler } from "../../src/main/deploy";
import type { ApprovalOutcome } from "../../src/worker/approval";

const HEAD = "a".repeat(40);

function setup({ head = HEAD, outcome = { kind: "allow", by: "owner-1" } as ApprovalOutcome } = {}) {
  const started: string[] = [];
  const asked: string[] = [];
  const deploy = createDeployHandler({
    mainHead: async () => head,
    startDeploy: async (sha) => void started.push(sha),
    askOwner: async (sha) => {
      asked.push(sha);
      return outcome;
    },
  });
  return { deploy, started, asked };
}

describe("createDeployHandler", () => {
  it("origin/main の先頭の sha で、主人が許可したら、監督役にデプロイを頼む", async () => {
    const { deploy, started, asked } = setup();

    const result = await deploy({ sha: HEAD });

    expect(asked).toEqual([HEAD]);
    expect(started).toEqual([HEAD]);
    expect(result.isError).toBeUndefined();
  });

  it("デプロイを頼んだら、終わると <deploy-report> が届くので主人の声かけを待たなくてよいと番頭に返す", async () => {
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
