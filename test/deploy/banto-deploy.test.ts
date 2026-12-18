import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../../deploy/banto-deploy");
const NEW_SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const PROGRESS_TS = "1700000000.000100";

type SlackCall = { method: string; fields: Record<string, string> };

/**
 * 監督役が呼ぶ外のコマンド（curl / git / bun / systemctl / journalctl / sleep）を偽物に差し替えて、
 * Slack に何を送ったかだけを見る。偽物の振る舞いは環境変数で切り替える。
 */
const FAKES: Record<string, string> = {
  curl: `#!/usr/bin/env bash
n=$(ls "$FAKE_CALLS" | wc -l)
printf '%s\\0' "$@" > "$FAKE_CALLS/$(printf '%04d' "$n")"
printf '{"ok":true,"channel":"C-main","ts":"${PROGRESS_TS}"}'
`,
  git: `#!/usr/bin/env bash
case "$*" in
  *" clone "*|clone*) mkdir -p "\${@: -1}" ;;
  *archive*) tar -c -f - -T /dev/null ;;
esac
`,
  bun: `#!/usr/bin/env bash
if [[ "$1" == "test" && -n "\${FAKE_TEST_FAIL:-}" ]]; then echo "(fail) テストが 1 件落ちました"; exit 1; fi
echo "bun $*"
`,
  systemctl: `#!/usr/bin/env bash
case "$*" in
  *MainPID*) echo 4242 ;;
  *NRestarts*) echo 0 ;;
  *is-active*) echo active ;;
  *restart*)
    if [[ "$(basename "$(readlink -f "$BANTO_STATE_DIR/current")")" != "\${FAKE_BROKEN_SHA:-}" ]]; then
      echo '{"pid":4242}' > "$BANTO_STATE_DIR/ready.json"
    fi ;;
esac
`,
  journalctl: `#!/usr/bin/env bash
printf '%s' "\${FAKE_JOURNAL:-}"
`,
  sleep: `#!/usr/bin/env bash
exit 0
`,
};

let root: string;
let state: string;
let calls: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "banto-deploy-"));
  state = join(root, "state");
  calls = join(root, "calls");
  const bin = join(root, "bin");
  for (const dir of [state, calls, bin]) mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(FAKES)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function deploy(env: Record<string, string> = {}) {
  return Bun.spawnSync(["bash", SCRIPT, NEW_SHA], {
    env: {
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      HOME: root,
      BANTO_STATE_DIR: state,
      BANTO_DEPLOY_REPO: "https://example.invalid/banto.git",
      BANTO_SLACK_BOT_TOKEN: "xoxb-test",
      BANTO_MAIN_SLACK_CHANNEL_ID: "C-main",
      BANTO_DEPLOY_READY_TIMEOUT: "1",
      FAKE_CALLS: calls,
      ...env,
    },
  });
}

function slackCalls(): SlackCall[] {
  return readdirSync(calls)
    .sort()
    .map((file) => {
      const args = readFileSync(join(calls, file), "utf8").split("\0");
      const url = args.find((arg) => arg.startsWith("https://slack.com/api/")) ?? "";
      const fields: Record<string, string> = {};
      args.forEach((arg, i) => {
        if (args[i - 1] !== "--data-urlencode") return;
        const eq = arg.indexOf("=");
        fields[arg.slice(0, eq)] = arg.slice(eq + 1);
      });
      return { method: url.replace("https://slack.com/api/", ""), fields };
    });
}

function givenPreviousRelease() {
  const previous = join(state, "releases", OLD_SHA);
  mkdirSync(previous, { recursive: true });
  writeFileSync(join(previous, ".banto-built"), "");
  symlinkSync(previous, join(state, "current"));
}

describe("banto-deploy の進み具合の知らせ", () => {
  it("動き出したら、検査より前に #main へ開始の投稿をする", () => {
    deploy();

    const [first] = slackCalls();
    expect(first?.method).toBe("chat.postMessage");
    expect(first?.fields.channel).toBe("C-main");
    expect(first?.fields.text).toContain("aaaaaaaa");
    expect(first?.fields.text).toContain("検査中");
  });

  it("そのあとの段階と結果は、最初の投稿を書き換えて伝える", () => {
    const result = deploy();

    expect(result.exitCode).toBe(0);
    const updates = slackCalls().filter((call) => call.method === "chat.update");
    expect(updates.every((call) => call.fields.ts === PROGRESS_TS)).toBe(true);
    expect(updates.map((call) => call.fields.text)).toEqual([
      expect.stringContaining("起動を確かめています"),
      expect.stringContaining("✅"),
    ]);
  });

  it("検査に失敗したら、結果を書き換え、検査ログの末尾をスレッドに書く", () => {
    const result = deploy({ FAKE_TEST_FAIL: "1" });

    expect(result.exitCode).toBe(1);
    const calls = slackCalls();
    expect(calls.find((call) => call.method === "chat.update")?.fields.text).toContain("❌");
    const detail = calls.find((call) => call.fields.thread_ts === PROGRESS_TS);
    expect(detail?.fields.text).toContain("テストが 1 件落ちました");
  });

  it("起動後のログにエラーらしい行があれば、件数を本文に出し、ログをスレッドに書く", () => {
    deploy({ FAKE_JOURNAL: "booted\nError: Slack の接続に失敗しました\nready\n" });

    const calls = slackCalls();
    const final = calls.filter((call) => call.method === "chat.update").at(-1);
    expect(final?.fields.text).toContain("✅");
    expect(final?.fields.text).toContain("エラーらしい行が 1 行");
    const detail = calls.find((call) => call.fields.thread_ts === PROGRESS_TS);
    expect(detail?.fields.text).toContain("Error: Slack の接続に失敗しました");
  });

  it("スレッドに書くログからは、トークンらしい文字列を伏せる", () => {
    deploy({
      FAKE_JOURNAL: "token=xoxb-1234-5678-abcdEFGH\nkey sk-ant-api03-SECRETvalue\nAuthorization: Bearer abc.def-ghi\n",
    });

    const detail = slackCalls().find((call) => call.fields.thread_ts === PROGRESS_TS)?.fields.text ?? "";
    expect(detail).not.toContain("xoxb-1234");
    expect(detail).not.toContain("SECRETvalue");
    expect(detail).not.toContain("abc.def-ghi");
    expect(detail).toContain("[伏せました]");
  });

  it("Slack の app トークンと、小文字の bearer の値も伏せる", () => {
    deploy({ FAKE_JOURNAL: "app=xapp-1-A0123-4567-abcdef\nauthorization: bearer lowercase.secret\n" });

    const detail = slackCalls().find((call) => call.fields.thread_ts === PROGRESS_TS)?.fields.text ?? "";
    expect(detail).not.toContain("xapp-1-A0123");
    expect(detail).not.toContain("lowercase.secret");
  });

  it("環境変数にあるトークンや鍵の値は、形によらずそのまま伏せる", () => {
    deploy({
      BANTO_SLACK_APP_TOKEN: "plain-looking-app-secret",
      ANTHROPIC_AUTH_TOKEN: "another/odd+secret=",
      FAKE_JOURNAL: "connecting with plain-looking-app-secret\nauth another/odd+secret= ok\n",
    });

    const detail = slackCalls().find((call) => call.fields.thread_ts === PROGRESS_TS)?.fields.text ?? "";
    expect(detail).not.toContain("plain-looking-app-secret");
    expect(detail).not.toContain("another/odd+secret=");
    expect(detail).toContain("connecting with [伏せました]");
  });

  it("起動後のログにエラーらしい行がなければ、本文に件数を出さない", () => {
    deploy({ FAKE_JOURNAL: "booted\nready\n" });

    const final = slackCalls()
      .filter((call) => call.method === "chat.update")
      .at(-1);
    expect(final?.fields.text).toContain("✅");
    expect(final?.fields.text).not.toContain("エラーらしい行");
  });

  it("新しいリリースが起動しなければ、前のリリースに戻したことを最初の投稿に書く", () => {
    givenPreviousRelease();

    const result = deploy({ FAKE_BROKEN_SHA: NEW_SHA });

    expect(result.exitCode).toBe(1);
    const final = slackCalls()
      .filter((call) => call.method === "chat.update")
      .at(-1);
    expect(final?.fields.text).toContain("⚠️");
    expect(final?.fields.text).toContain("bbbbbbbb");
  }, 15_000);
});
