import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployResultWatcher } from "../../src/main/deploy-report";

const NEW_SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const FINISHED_AT = "2026-12-19T01:02:03Z";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "banto-deploy-report-"));
  path = join(dir, "deploy-result.json");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const pushed: string[] = [];
  const logs: unknown[] = [];
  const watcher = new DeployResultWatcher({ path, push: (text) => void pushed.push(text), log: (...args) => void logs.push(args) });
  return { watcher, pushed, logs };
}

function givenResult(result: Record<string, unknown>) {
  writeFileSync(path, JSON.stringify(result));
}

describe("DeployResultWatcher", () => {
  it("デプロイが通った結果があれば、入れた sha と結果を <deploy-report> としてチーフに渡す", async () => {
    const { watcher, pushed } = setup();
    givenResult({ sha: NEW_SHA, outcome: "deployed", running: NEW_SHA, finishedAt: FINISHED_AT });

    await watcher.check();

    expect(pushed).toEqual([`<deploy-report sha="${NEW_SHA}" outcome="deployed" running="${NEW_SHA}" finished_at="${FINISHED_AT}" />`]);
  });

  it("前のリリースに戻した結果なら、戻した先の sha を running で渡す", async () => {
    const { watcher, pushed } = setup();
    givenResult({ sha: NEW_SHA, outcome: "rolled-back", running: OLD_SHA, finishedAt: FINISHED_AT });

    await watcher.check();

    expect(pushed).toEqual([`<deploy-report sha="${NEW_SHA}" outcome="rolled-back" running="${OLD_SHA}" finished_at="${FINISHED_AT}" />`]);
  });

  it("結果のファイルが無ければ、何も渡さない（デプロイ以外の再起動）", async () => {
    const { watcher, pushed } = setup();

    await watcher.check();

    expect(pushed).toEqual([]);
  });

  it("一度渡した結果は消し、次に確かめたときに二度渡さない", async () => {
    const { watcher, pushed } = setup();
    givenResult({ sha: NEW_SHA, outcome: "deployed", running: NEW_SHA, finishedAt: FINISHED_AT });

    await watcher.check();
    await watcher.check();

    expect(pushed).toHaveLength(1);
    expect(existsSync(path)).toBe(false);
  });

  it("確かめている途中にもう一度確かめても、同じ結果を二度渡さない", async () => {
    const { watcher, pushed } = setup();
    givenResult({ sha: NEW_SHA, outcome: "deployed", running: NEW_SHA, finishedAt: FINISHED_AT });

    await Promise.all([watcher.check(), watcher.check()]);

    expect(pushed).toHaveLength(1);
  });

  it("形の合わない結果は渡さずに消し、記録だけ残す", async () => {
    const { watcher, pushed, logs } = setup();
    givenResult({ sha: "not-a-sha", outcome: "deployed", running: NEW_SHA, finishedAt: FINISHED_AT });

    await watcher.check();

    expect(pushed).toEqual([]);
    expect(existsSync(path)).toBe(false);
    expect(logs).toHaveLength(1);
  });

  it("知らない outcome は渡さない", async () => {
    const { watcher, pushed } = setup();
    givenResult({ sha: NEW_SHA, outcome: "<message>", running: NEW_SHA, finishedAt: FINISHED_AT });

    await watcher.check();

    expect(pushed).toEqual([]);
  });

  it("JSON として読めない結果も渡さずに消す", async () => {
    const { watcher, pushed } = setup();
    writeFileSync(path, "{broken");

    await watcher.check();

    expect(pushed).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it("動いているリリースが分からない結果（broken）では running を空で渡す", async () => {
    const { watcher, pushed } = setup();
    givenResult({ sha: NEW_SHA, outcome: "broken", running: "", finishedAt: FINISHED_AT });

    await watcher.check();

    expect(pushed).toEqual([`<deploy-report sha="${NEW_SHA}" outcome="broken" running="" finished_at="${FINISHED_AT}" />`]);
  });
});
