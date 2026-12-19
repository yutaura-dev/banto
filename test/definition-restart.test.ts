import { describe, expect, it } from "bun:test";
import { restartForChiefTools, type ChiefToolsRestartDeps } from "../src/definition-restart";

function setup(overrides: Partial<ChiefToolsRestartDeps> = {}) {
  const steps: string[] = [];
  const notices: string[] = [];
  const deps: ChiefToolsRestartDeps = {
    idle: async () => void steps.push("idle"),
    deployRunning: async () => {
      steps.push("deploy-check");
      return false;
    },
    restart: async () => void steps.push("restart"),
    notify: async (text) => void notices.push(text),
    ...overrides,
  };
  return { deps, steps, notices };
}

describe("restartForChiefTools", () => {
  it("許した変更を効かせる処理が終わってから、デプロイ中でないのを確かめて立ち上げ直す", async () => {
    const { deps, steps, notices } = setup();

    expect(await restartForChiefTools(deps)).toBe("restarted");
    expect(steps).toEqual(["idle", "deploy-check", "restart"]);
    expect(notices).toEqual([]);
  });

  it("デプロイ中なら立ち上げ直さず、立ち上げ直せば効くことを #main に知らせる", async () => {
    const { deps, steps, notices } = setup({ deployRunning: async () => true });

    expect(await restartForChiefTools(deps)).toBe("deploying");
    expect(steps).not.toContain("restart");
    expect(notices[0]).toContain("立ち上げ直せば効きます");
  });

  it("デプロイ中かを確かめられなければ、デプロイ中とみなして立ち上げ直さない", async () => {
    const { deps, steps } = setup({
      deployRunning: async () => {
        throw new Error("systemctl failed");
      },
    });

    expect(await restartForChiefTools(deps)).toBe("deploying");
    expect(steps).not.toContain("restart");
  });

  it("立ち上げ直しに失敗したら、#main に知らせる", async () => {
    const { deps, notices } = setup({
      restart: async () => {
        throw new Error("unit not found");
      },
    });

    expect(await restartForChiefTools(deps)).toBe("failed");
    expect(notices[0]).toContain("立ち上げ直せませんでした");
  });
});
