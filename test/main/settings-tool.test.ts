import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChangeSettingsHandler, createShowSettingsHandler, takeSettingsApplied, type SettingChange } from "../../src/main/settings-tool";
import type { ApprovalOutcome } from "../../src/worker/approval";
import type { SettingsPolicy } from "../../src/settings";

const POLICY: SettingsPolicy = { home: "/home/someone", protectedDirs: ["/home/someone/.config/banto"], writableDirs: ["/home/someone/.bun"] };

let dir: string;
let path: string;
let appliedPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "banto-settings-"));
  path = join(dir, "settings", "banto.env");
  appliedPath = join(dir, "settings-applied.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function seed(content: string) {
  await mkdir(join(dir, "settings"), { recursive: true });
  await writeFile(path, content);
}

async function fileContent(): Promise<string | undefined> {
  return readFile(path, "utf8").catch(() => undefined);
}

type SetupOptions = {
  outcome?: ApprovalOutcome;
  baseline?: Record<string, string | undefined>;
  deployRunning?: boolean;
  validateConfig?: (env: Record<string, string | undefined>) => void;
  restartFails?: boolean;
  maxCardChars?: number;
  /** カードを出したあと、主人が答えるまでのあいだに起きること */
  whileAsking?: () => Promise<void>;
  /** 承認のあとの 2 度目の確かめで、デプロイが始まっているか */
  deployRunningAfterApproval?: boolean;
  checkReadPath?: (path: string) => Promise<string | undefined>;
  bashSandboxEnabled?: boolean;
};

function setup(options: SetupOptions = {}) {
  const cards: Record<string, unknown>[] = [];
  const events: string[] = [];
  const logs: { message: string; fields: Record<string, unknown> }[] = [];
  let deployChecks = 0;
  const handler = createChangeSettingsHandler({
    path,
    appliedPath,
    baseline: options.baseline ?? {},
    policy: POLICY,
    validateConfig: options.validateConfig ?? (() => {}),
    deployRunning: async () => (deployChecks++ === 0 ? (options.deployRunning ?? false) : (options.deployRunningAfterApproval ?? options.deployRunning ?? false)),
    checkReadPath: options.checkReadPath ?? (async () => undefined),
    log: (message, fields) => logs.push({ message, fields }),
    askOwner: async (input) => {
      cards.push(input);
      events.push("ask");
      await options.whileAsking?.();
      return options.outcome ?? { kind: "allow", by: "owner-1" };
    },
    restart: async () => {
      events.push("restart");
      if (options.restartFails) throw new Error("systemctl が見つかりません");
    },
    maxCardChars: options.maxCardChars ?? 1500,
    bashSandboxEnabled: options.bashSandboxEnabled ?? true,
  });
  const change = (changes: SettingChange[]) => handler({ changes });
  return { change, cards, events, logs };
}

describe("change_settings の道具", () => {
  it("主人が許可したら、カードに出した差分どおりに書き、banto を立ち上げ直す", async () => {
    const { change, cards, events } = setup();

    const result = await change([{ key: "BANTO_WORKER_BASH_SANDBOX_READ_PATHS", op: "set", value: "/home/someone/.aws" }]);

    expect(result.isError).toBeUndefined();
    expect(await fileContent()).toBe("BANTO_WORKER_BASH_SANDBOX_READ_PATHS=/home/someone/.aws\n");
    expect(cards[0]?.diff).toEqual(["+BANTO_WORKER_BASH_SANDBOX_READ_PATHS=/home/someone/.aws"]);
    expect(events).toEqual(["ask", "restart"]);
  });

  it("カードには、いま効いている値（env から来たものを含む）と、変えたあとの値を出す", async () => {
    const { change, cards } = setup({ baseline: { BANTO_WORKER_BASH_SANDBOX_DOMAINS: "example.org" } });

    await change([{ key: "BANTO_WORKER_BASH_SANDBOX_DOMAINS", op: "add", value: "*.amazonaws.com" }]);

    expect(cards[0]?.effective).toEqual([
      { key: "BANTO_WORKER_BASH_SANDBOX_DOMAINS", before: "example.org（env ファイルか既定）", after: "example.org,*.amazonaws.com" },
    ]);
    expect(await fileContent()).toBe("BANTO_WORKER_BASH_SANDBOX_DOMAINS=example.org,*.amazonaws.com\n");
  });

  it("カードには、承認すると banto を立ち上げ直すことを書く", async () => {
    const { change, cards } = setup();
    await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(String(cards[0]?.apply)).toContain("立ち上げ直します");
  });

  it("既にある行を置き換えるときは、消える行と足す行を差分に出す", async () => {
    await seed("# メモ\nBANTO_WORKER_MAX_CONCURRENCY=3\n");
    const { change, cards } = setup();

    await change([{ key: "BANTO_WORKER_MAX_CONCURRENCY", op: "set", value: "5" }]);

    expect(cards[0]?.diff).toEqual(["-BANTO_WORKER_MAX_CONCURRENCY=3", "+BANTO_WORKER_MAX_CONCURRENCY=5"]);
    expect(await fileContent()).toBe("# メモ\nBANTO_WORKER_MAX_CONCURRENCY=5\n");
  });

  it("並びの鍵から要素を除ける", async () => {
    await seed("BANTO_WORKER_BASH_SANDBOX_DOMAINS=a.example.org,b.example.org\n");
    const { change } = setup();
    await change([{ key: "BANTO_WORKER_BASH_SANDBOX_DOMAINS", op: "remove", value: "a.example.org" }]);
    expect(await fileContent()).toBe("BANTO_WORKER_BASH_SANDBOX_DOMAINS=b.example.org\n");
  });

  it("env にも値がある並びを全部除いたら、空の値を書いて env の値を効かせない", async () => {
    const { change } = setup({ baseline: { BANTO_WORKER_BASH_SANDBOX_DOMAINS: "example.org" } });
    await change([{ key: "BANTO_WORKER_BASH_SANDBOX_DOMAINS", op: "remove", value: "example.org" }]);
    expect(await fileContent()).toBe("BANTO_WORKER_BASH_SANDBOX_DOMAINS=\n");
  });

  it("unset は設定のファイルから行を消し、env か既定の値に戻す", async () => {
    await seed("BANTO_WORKER_REVIEW=off\n");
    const { change, cards } = setup({ baseline: { BANTO_WORKER_REVIEW: "on" } });
    await change([{ key: "BANTO_WORKER_REVIEW", op: "unset" }]);
    expect(await fileContent()).toBe("");
    expect(cards[0]?.effective).toEqual([{ key: "BANTO_WORKER_REVIEW", before: "off（設定のファイル）", after: "on（env ファイルか既定）" }]);
  });

  it.each<[string, ApprovalOutcome]>([
    ["拒否", { kind: "deny", by: "owner-1" }],
    ["期限切れ", { kind: "expired" }],
    ["再起動による取り消し", { kind: "cancelled" }],
  ])("%sのときは何も書かず、立ち上げ直さない", async (_label, outcome) => {
    const { change, events } = setup({ outcome });

    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);

    expect(result.isError).toBe(true);
    expect(await fileContent()).toBeUndefined();
    expect(events).toEqual(["ask"]);
  });

  it("カードを出したあとに設定のファイルが変わったら、承認されても書かない", async () => {
    const { change, events } = setup({ whileAsking: () => seed("BANTO_WORKER_REVIEW=on\n") });

    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);

    expect(result.isError).toBe(true);
    expect(await fileContent()).toBe("BANTO_WORKER_REVIEW=on\n");
    expect(events).toEqual(["ask"]);
  });

  it("承認を待っているあいだに来た次の変更は、カードを出さずに断る", async () => {
    let release: () => void = () => {};
    const first = setup({ whileAsking: () => new Promise<void>((resolve) => (release = resolve)) });
    const pending = first.change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    while (first.cards.length === 0) await Bun.sleep(1);

    const second = await first.change([{ key: "BANTO_WORKER_MAX_CONCURRENCY", op: "set", value: "4" }]);

    expect(second.isError).toBe(true);
    expect(first.cards).toHaveLength(1);
    release();
    await pending;
  });

  it.each<[string, SettingChange]>([
    ["秘匿値の鍵", { key: "BANTO_SLACK_BOT_TOKEN", op: "set", value: "xoxb-1" }],
    ["知らない鍵", { key: "BANTO_SOMETHING", op: "set", value: "x" }],
    ["形の違う値", { key: "BANTO_WORKER_BASH_SANDBOX_READ_PATHS", op: "set", value: "~/.aws" }],
    ["秘匿値の置き場に重なる場所", { key: "BANTO_WORKER_BASH_SANDBOX_READ_PATHS", op: "add", value: "/home/someone/.config" }],
    ["並びでない鍵への add", { key: "BANTO_WORKER_REVIEW", op: "add", value: "off" }],
    ["値の無い set", { key: "BANTO_WORKER_REVIEW", op: "set" }],
  ])("%sは、カードを出さずに断る", async (_label, request) => {
    const { change, cards } = setup();

    const result = await change([request]);

    expect(result.isError).toBe(true);
    expect(cards).toHaveLength(0);
    expect(await fileContent()).toBeUndefined();
  });

  it("断る理由に、秘匿値かもしれない値を写さない", async () => {
    const { change } = setup();
    const result = await change([{ key: "BANTO_SLACK_BOT_TOKEN", op: "set", value: "xoxb-secret" }]);
    expect(result.content[0]?.text).not.toContain("xoxb-secret");
  });

  it("同じ鍵を 2 度変えようとしたら断る", async () => {
    const { change, cards } = setup();
    const result = await change([
      { key: "BANTO_WORKER_REVIEW", op: "set", value: "off" },
      { key: "BANTO_WORKER_REVIEW", op: "set", value: "on" },
    ]);
    expect(result.isError).toBe(true);
    expect(cards).toHaveLength(0);
  });

  it("何も変わらない変更は、カードを出さずに断る", async () => {
    await seed("BANTO_WORKER_REVIEW=off\n");
    const { change, cards } = setup();
    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(result.isError).toBe(true);
    expect(cards).toHaveLength(0);
  });

  it("変えたあとの設定で banto が立ち上がれないなら、カードを出さずに断る", async () => {
    const { change, cards } = setup({
      validateConfig: (env) => {
        if (env.BANTO_WORKER_REVIEW === "off") throw new Error("起動できない組み合わせです");
      },
    });
    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("起動できない組み合わせです");
    expect(cards).toHaveLength(0);
  });

  it("デプロイの途中は、立ち上げ直しがぶつかるので断る", async () => {
    const { change, cards } = setup({ deployRunning: true });
    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(result.isError).toBe(true);
    expect(cards).toHaveLength(0);
  });

  it("差分がカードに収まらないときは、見えない部分を承認させないよう断る", async () => {
    const { change, cards } = setup({ maxCardChars: 200 });
    const result = await change([{ key: "BANTO_WORKER_BASH_SANDBOX_DOMAINS", op: "set", value: Array.from({ length: 20 }, (_, i) => `host${i}.example.org`).join(",") }]);
    expect(result.isError).toBe(true);
    expect(cards).toHaveLength(0);
  });

  it("設定のファイルが壊れていたら、書き換えずに断る", async () => {
    await seed("これは壊れた行\n");
    const { change, cards } = setup();
    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(result.isError).toBe(true);
    expect(cards).toHaveLength(0);
    expect(await fileContent()).toBe("これは壊れた行\n");
  });

  it("立ち上げ直しに失敗したら、書いたことと、次に立ち上がったときに効くことを返す", async () => {
    const { change } = setup({ restartFails: true });
    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("書き込みました");
    expect(await fileContent()).toBe("BANTO_WORKER_REVIEW=off\n");
  });

  it("読ませる場所がディスクの上で symlink なら、カードを出さずに断る", async () => {
    const { change, cards } = setup({ checkReadPath: async (p) => (p === "/home/someone/link" ? "symlink です" : undefined) });
    const result = await change([{ key: "BANTO_WORKER_BASH_SANDBOX_READ_PATHS", op: "add", value: "/home/someone/.aws,/home/someone/link" }]);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("symlink です");
    expect(cards).toHaveLength(0);
  });

  it("承認を待つあいだにデプロイが始まったら、許可されても書かない", async () => {
    const { change, events } = setup({ deployRunningAfterApproval: true });
    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(result.isError).toBe(true);
    expect(await fileContent()).toBeUndefined();
    expect(events).toEqual(["ask"]);
  });

  it("承認の記録を書けなければ、本体を書かずに断り、本体と記録がずれないようにする", async () => {
    await seed("BANTO_WORKER_REVIEW=on\n");
    await mkdir(join(`${path}.approved`, "blocker"), { recursive: true });
    const { change, events } = setup();

    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);

    expect(result.isError).toBe(true);
    expect(await fileContent()).toBe("BANTO_WORKER_REVIEW=on\n");
    expect(events).not.toContain("restart");
  });

  it("チーフの Bash の sandbox が off なら、カードを出さず、何も書かずに理由を返して断る", async () => {
    await seed("BANTO_WORKER_REVIEW=on\n");
    const { change, cards, events } = setup({ bashSandboxEnabled: false });

    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("BANTO_BASH_SANDBOX");
    expect(cards).toHaveLength(0);
    expect(events).not.toContain("restart");
    expect(await fileContent()).toBe("BANTO_WORKER_REVIEW=on\n");
  });

  it("書く前の中身を .prev に残し、起動できないときに戻せるようにする", async () => {
    await seed("BANTO_WORKER_REVIEW=on\n");
    const { change } = setup();
    await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(await readFile(`${path}.prev`, "utf8")).toBe("BANTO_WORKER_REVIEW=on\n");
  });

  it("承認して書いた中身を .approved に残し、道具の外で書き換えられたら起動のときに見つけられるようにする", async () => {
    await seed("BANTO_WORKER_REVIEW=on\n");
    const { change } = setup();
    await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(await readFile(`${path}.approved`, "utf8")).toBe("BANTO_WORKER_REVIEW=off\n");
  });

  it("書いたことを、鍵と承認した人と一緒にログに残す", async () => {
    const { change, logs } = setup();
    await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(logs).toContainEqual({ message: "settings changed", fields: { keys: ["BANTO_WORKER_REVIEW"], approvedBy: "owner-1", path } });
  });

  it("反映の記録を書けなくても、立ち上げ直して設定を効かせる", async () => {
    await mkdir(appliedPath, { recursive: true });
    const { change, events, logs } = setup();
    const result = await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(result.isError).toBeUndefined();
    expect(events).toEqual(["ask", "restart"]);
    expect(logs.some((log) => log.message === "settings applied record not written")).toBe(true);
  });

  it("立ち上げ直しに失敗したら、ログにも残す", async () => {
    const { change, logs } = setup({ restartFails: true });
    await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);
    expect(logs.some((log) => log.message === "settings restart failed")).toBe(true);
  });

  it("書いたら、立ち上がり直したあとにチーフへ知らせる記録を残す", async () => {
    const { change } = setup();
    await change([{ key: "BANTO_WORKER_REVIEW", op: "set", value: "off" }]);

    const notice = await takeSettingsApplied(appliedPath);

    expect(notice).toBe('<settings-applied keys="BANTO_WORKER_REVIEW" />');
    expect(await takeSettingsApplied(appliedPath)).toBeUndefined();
  });
});

describe("settings の道具", () => {
  it("書ける鍵ごとに、いま効いている値と出どころを返す", async () => {
    await seed("BANTO_WORKER_REVIEW=off\n");
    const show = createShowSettingsHandler({ path, baseline: { BANTO_WORKER_MAX_CONCURRENCY: "3", BANTO_SLACK_BOT_TOKEN: "xoxb-secret" }, policy: POLICY, bashSandboxEnabled: true });

    const text = (await show()).content[0]?.text ?? "";

    expect(text).toContain("BANTO_WORKER_REVIEW=off（設定のファイル）");
    expect(text).toContain("BANTO_WORKER_MAX_CONCURRENCY=3（env ファイルか既定）");
    expect(text).toContain("BANTO_WORKER_BASH_SANDBOX_DOMAINS（未設定）");
    expect(text).toContain(path);
    expect(text).not.toContain("xoxb-secret");
  });

  it("チーフの Bash の sandbox が off なら、設定のファイルを読まず、env の値だけと、使えないことを返す", async () => {
    await seed("BANTO_WORKER_REVIEW=off\n");
    const show = createShowSettingsHandler({ path, baseline: { BANTO_WORKER_MAX_CONCURRENCY: "3" }, policy: POLICY, bashSandboxEnabled: false });

    const text = (await show()).content[0]?.text ?? "";

    expect(text).not.toContain("BANTO_WORKER_REVIEW=off");
    expect(text).toContain("BANTO_WORKER_MAX_CONCURRENCY=3（env ファイルか既定）");
    expect(text).toContain("BANTO_BASH_SANDBOX が off");
    expect(text).toContain("は読んでいません");
  });
});
