import { describe, expect, it } from "bun:test";
import { createDeployHandler } from "../../src/main/deploy";

const HEAD = "a".repeat(40);

function setup(head = HEAD) {
  const started: string[] = [];
  const deploy = createDeployHandler({
    mainHead: async () => head,
    startDeploy: async (sha) => void started.push(sha),
  });
  return { deploy, started };
}

describe("createDeployHandler", () => {
  it("origin/main の先頭の sha なら、監督役にデプロイを頼む", async () => {
    const { deploy, started } = setup();

    const result = await deploy({ sha: HEAD });

    expect(started).toEqual([HEAD]);
    expect(result.isError).toBeUndefined();
  });

  it("origin/main の先頭と違う sha は、デプロイせずにエラーとして返す", async () => {
    const { deploy, started } = setup();

    const result = await deploy({ sha: "b".repeat(40) });

    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(HEAD);
  });

  it("40 桁の sha でなければ、デプロイせずにエラーとして返す", async () => {
    const { deploy, started } = setup();

    const result = await deploy({ sha: "main; rm -rf /" });

    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
  });
});
