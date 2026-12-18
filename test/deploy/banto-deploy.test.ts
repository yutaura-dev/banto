import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../../deploy/banto-deploy");
const NEW_SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const PROGRESS_TS = "1700000000.000100";

type SlackCall = { method: string; args: string[]; fields: Record<string, string>; returnedTs: string; stdin: string };

/**
 * 監督役が呼ぶ外のコマンド（curl / git / bun / systemctl / journalctl / sleep）を偽物に差し替えて、
 * Slack に何を送ったかだけを見る。偽物の振る舞いは環境変数で切り替える。
 */
const FAKES: Record<string, string> = {
  // スレッドへの投稿には別の ts を返す。書き換えが進み具合の投稿か、スレッドのどの 1 通に向いているかを見分けるため
  // FAKE_SLACK_STALLS: スレッドの 1 通への書き換えが返らない。--max-time があれば本物と同じく 28 で終わる（テストを遅くしないよう待ちは短い）。
  // 途中の書き換えだけは上限によらず止まり続け、監督役が待ちを打ち切ることを確かめる
  curl: `#!/usr/bin/env bash
ts="${PROGRESS_TS}"
for arg in "$@"; do [[ "$arg" == thread_ts=* ]] && ts="1700000001.$$"; done
stdin=""
for arg in "$@"; do [[ "$arg" == "@-" ]] && stdin="$(cat)"; done
printf '%s\\0' "$@" "__ts=$ts" "__stdin=$stdin" > "$FAKE_CALLS/$(date +%s%N)-$$"
args="$*"
if [[ -n "\${FAKE_SLACK_STALLS:-}" && "$args" == *chat.update* && "$args" != *"ts=${PROGRESS_TS}"* ]]; then
  exec {fd}<> <(:)
  if [[ "$args" == *"--max-time"* && "$args" != *途中* ]]; then read -t 0.2 -u "$fd" || true; exit 28; fi
  read -t 60 -u "$fd" || true
  exit 28
fi
if [[ -n "\${FAKE_FINAL_UPDATE_FAILS:-}" && "$args" == *chat.update* && "$args" != *"ts=${PROGRESS_TS}"* && "$args" != *途中* ]]; then
  printf '{"ok":false,"error":"ratelimited"}'
  exit 0
fi
# FAKE_BLOCKS_REJECTED=update なら、書き換えのときだけブロックを受け付けない
if [[ -n "\${FAKE_BLOCKS_REJECTED:-}" && ( "$FAKE_BLOCKS_REJECTED" != update || "$args" == *chat.update* ) ]]; then
  for arg in "$@"; do
    if [[ "$arg" == blocks=* ]]; then printf '{"ok":false,"error":"invalid_blocks"}'; exit 0; fi
  done
fi
printf '{"ok":true,"channel":"C-main","ts":"%s"}' "$ts"
`,
  git: `#!/usr/bin/env bash
case "$*" in
  *" clone "*|clone*) mkdir -p "\${@: -1}" ;;
  *archive*) tar -c -f - -T /dev/null ;;
esac
`,
  bun: `#!/usr/bin/env bash
# FAKE_TEST_PARTIAL は改行なしで同じ printf に続け、書いている途中の行をまねる
if [[ "$1" == "test" && -n "\${FAKE_TEST_OUTPUT:-}" ]]; then printf '%s\\n%s' "$FAKE_TEST_OUTPUT" "\${FAKE_TEST_PARTIAL:-}"; fi
if [[ "$1" == "test" && -n "\${FAKE_WAIT_FOR_CHECK_LOG:-}" ]]; then wait-for-live-update "$FAKE_WAIT_FOR_CHECK_LOG" || exit 1; fi
if [[ "$1" == "test" && -n "\${FAKE_TEST_PARTIAL:-}" ]]; then printf '%s\\n' "\${FAKE_TEST_PARTIAL_REST:-}"; fi
# 監督役が親か親の親かは bash が fork を省くかで変わるので、祖先をたどって探す
if [[ "$1" == "test" && -n "\${FAKE_TERM_DEPLOY:-}" ]]; then
  pid=$PPID
  until [[ "$pid" -le 1 ]] || tr '\\0' ' ' < "/proc/$pid/cmdline" | grep -q banto-deploy; do pid="$(cut -d' ' -f4 "/proc/$pid/stat")"; done
  [[ "$pid" -gt 1 ]] && kill -TERM "$pid"
fi
if [[ "$1" == "test" && -n "\${FAKE_TEST_FAIL:-}" ]]; then echo "(fail) テストが 1 件落ちました"; exit 1; fi
echo "bun $*"
`,
  systemctl: `#!/usr/bin/env bash
case "$*" in
  *MainPID*) echo 4242 ;;
  *NRestarts*) echo 0 ;;
  *is-active*)
    if [[ -n "\${FAKE_WAIT_FOR_BOOT_LOG:-}" ]]; then wait-for-live-update "$FAKE_WAIT_FOR_BOOT_LOG" || exit 1; fi
    echo active ;;
  *restart*)
    if [[ -n "\${FAKE_RESTART_FAILS:-}" ]]; then exit 1; fi
    # FAKE_BROKEN_SHA: 起動しないリリースの sha。空白区切りで複数書ける
    if [[ " \${FAKE_BROKEN_SHA:-} " != *" $(basename "$(readlink -f "$BANTO_STATE_DIR/current")") "* ]]; then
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
  // 監督役が途中で chat.update を送るまで、検査や起動確認を止めておく。届かなければ失敗させ、デプロイも落とす。
  // 偽の sleep はすぐ終わるので、ここでは read -t で本当に待ち、回数に上限を置いてテストが止まらないようにする
  "wait-for-live-update": `#!/usr/bin/env bash
exec {fd}<> <(:)
for _ in $(seq 40); do
  for file in "$FAKE_CALLS"/*; do
    [[ -f "$file" ]] || continue
    call="$(tr '\\0' '\\n' < "$file")"
    [[ "$call" == *chat.update* && "$call" == *"$1"* ]] && exit 0
  done
  read -t 0.05 -u "$fd" || true
done
exit 1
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

function deploy(env: Record<string, string> = {}, options: { timeout?: number } = {}) {
  return Bun.spawnSync(["bash", SCRIPT, NEW_SHA], {
    ...options,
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
      const returnedTs = args.find((arg) => arg.startsWith("__ts="))?.slice("__ts=".length) ?? "";
      const stdin = args.find((arg) => arg.startsWith("__stdin="))?.slice("__stdin=".length) ?? "";
      const curlArgs = args.filter((arg) => !arg.startsWith("__"));
      return { method: url.replace("https://slack.com/api/", ""), args: curlArgs, fields, returnedTs, stdin };
    });
}

/** スレッドに投稿した 1 通ごとに、最初の文とその後の書き換えを順に並べる */
function threadMessages(): string[][] {
  const messages = new Map<string, string[]>();
  for (const call of slackCalls()) {
    if (call.method === "chat.postMessage" && call.fields.thread_ts === PROGRESS_TS) {
      messages.set(call.returnedTs, [call.fields.text ?? ""]);
    } else if (call.method === "chat.update") {
      messages.get(call.fields.ts ?? "")?.push(call.fields.text ?? "");
    }
  }
  return [...messages.values()];
}

function threadText(): string {
  return threadMessages()
    .map((history) => history.at(-1))
    .join("\n");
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
    const updates = slackCalls().filter((call) => call.method === "chat.update" && call.fields.ts === PROGRESS_TS);
    expect(updates.map((call) => call.fields.text)).toEqual([
      expect.stringContaining("起動を確かめています"),
      expect.stringContaining("✅"),
    ]);
  });

  it("検査に失敗したら、結果を書き換え、検査ログの末尾をスレッドに書く", () => {
    const result = deploy({ FAKE_TEST_FAIL: "1" });

    expect(result.exitCode).toBe(1);
    const final = slackCalls()
      .filter((call) => call.method === "chat.update" && call.fields.ts === PROGRESS_TS)
      .at(-1);
    expect(final?.fields.text).toContain("❌");
    expect(threadText()).toContain("テストが 1 件落ちました");
  });

  it("起動後のログにエラーらしい行があれば、件数を本文に出し、ログをスレッドに書く", () => {
    deploy({ FAKE_JOURNAL: "booted\nError: Slack の接続に失敗しました\nready\n" });

    const final = slackCalls()
      .filter((call) => call.method === "chat.update" && call.fields.ts === PROGRESS_TS)
      .at(-1);
    expect(final?.fields.text).toContain("✅");
    expect(final?.fields.text).toContain("エラーらしい行が 1 行");
    expect(threadText()).toContain("Error: Slack の接続に失敗しました");
  });

  it("スレッドに書くログからは、トークンらしい文字列を伏せる", () => {
    deploy({
      FAKE_JOURNAL: "token=xoxb-1234-5678-abcdEFGH\nkey sk-ant-api03-SECRETvalue\nAuthorization: Bearer abc.def-ghi\n",
    });

    const detail = threadText();
    expect(detail).not.toContain("xoxb-1234");
    expect(detail).not.toContain("SECRETvalue");
    expect(detail).not.toContain("abc.def-ghi");
    expect(detail).toContain("[伏せました]");
  });

  it("Slack の app トークンと、小文字の bearer の値も伏せる", () => {
    deploy({ FAKE_JOURNAL: "app=xapp-1-A0123-4567-abcdef\nauthorization: bearer lowercase.secret\n" });

    const detail = threadText();
    expect(detail).not.toContain("xapp-1-A0123");
    expect(detail).not.toContain("lowercase.secret");
  });

  it("環境変数にあるトークンや鍵の値は、形によらずそのまま伏せる", () => {
    deploy({
      BANTO_SLACK_APP_TOKEN: "plain-looking-app-secret",
      ANTHROPIC_AUTH_TOKEN: "another/odd+secret=",
      FAKE_JOURNAL: "connecting with plain-looking-app-secret\nauth another/odd+secret= ok\n",
    });

    const detail = threadText();
    expect(detail).not.toContain("plain-looking-app-secret");
    expect(detail).not.toContain("another/odd+secret=");
    expect(detail).toContain("connecting with [伏せました]");
  });

  it("起動後のログにエラーらしい行がなければ、本文に件数を出さない", () => {
    deploy({ FAKE_JOURNAL: "booted\nready\n" });

    const final = slackCalls()
      .filter((call) => call.method === "chat.update" && call.fields.ts === PROGRESS_TS)
      .at(-1);
    expect(final?.fields.text).toContain("✅");
    expect(final?.fields.text).not.toContain("エラーらしい行");
  });

  it("新しいリリースが起動しなければ、前のリリースに戻したことを最初の投稿に書く", () => {
    givenPreviousRelease();

    const result = deploy({ FAKE_BROKEN_SHA: NEW_SHA });

    expect(result.exitCode).toBe(1);
    const final = slackCalls()
      .filter((call) => call.method === "chat.update" && call.fields.ts === PROGRESS_TS)
      .at(-1);
    expect(final?.fields.text).toContain("⚠️");
    expect(final?.fields.text).toContain("bbbbbbbb");
  }, 15_000);

  it("スレッドへの書き換えに Slack が応答しなくなっても、前のリリースに戻すところまで進んで終わる", () => {
    givenPreviousRelease();

    const result = deploy({ FAKE_BROKEN_SHA: NEW_SHA, FAKE_SLACK_STALLS: "1" }, { timeout: 40_000 });

    expect(result.exitCode).toBe(1);
    expect(readlinkSync(join(state, "current"))).toBe(join(state, "releases", OLD_SHA));
    const final = slackCalls()
      .filter((call) => call.method === "chat.update" && call.fields.ts === PROGRESS_TS)
      .at(-1);
    expect(final?.fields.text).toContain("⚠️");
  }, 45_000);
});

type PlanTask = { task_id: string; title: string; status: string };
type PlanBlock = { type: string; title: string; tasks: PlanTask[] };

/** 進み具合の投稿（#main の 1 通）に送った plan ブロックを、送った順に並べる */
function progressPlans(): PlanBlock[] {
  return slackCalls()
    .filter((call) => call.fields.blocks !== undefined && call.fields.thread_ts === undefined)
    .filter((call) => call.method === "chat.postMessage" || call.fields.ts === PROGRESS_TS)
    .map((call) => {
      const blocks = JSON.parse(call.fields.blocks ?? "[]") as PlanBlock[];
      expect(blocks).toHaveLength(1);
      return blocks[0] as PlanBlock;
    });
}

function statuses(plan: PlanBlock | undefined): Record<string, string> {
  return Object.fromEntries((plan?.tasks ?? []).map((task) => [task.task_id, task.status]));
}

describe("banto-deploy の #main の plan ブロック", () => {
  it("始めの投稿は、検査を進行中のタスクにした plan ブロックで出し、text も残す", () => {
    deploy();

    const [first] = slackCalls();
    const [plan] = progressPlans();
    expect(plan?.type).toBe("plan");
    expect(plan?.title).toContain("aaaaaaaa");
    expect(plan?.tasks).toEqual([{ task_id: "check", title: "検査（install / 型検査 / テスト）", status: "in_progress" }]);
    expect(first?.fields.text).toContain("検査中");
  });

  it("検査が通ると、検査と入れ替えを完了にし、起動確認を進行中にする", () => {
    deploy();

    expect(statuses(progressPlans()[1])).toEqual({ check: "complete", switch: "complete", boot: "in_progress" });
  });

  it("デプロイできたら、すべてのタスクを完了にし、見出しで成功を伝える", () => {
    deploy();

    const final = progressPlans().at(-1);
    expect(statuses(final)).toEqual({ check: "complete", switch: "complete", boot: "complete" });
    expect(final?.title).toContain("デプロイしました");
  });

  it("起動後のログにエラーらしい行があれば、起動確認のタスクに行数を出す", () => {
    deploy({ FAKE_JOURNAL: "booted\nError: 接続に失敗しました\n" });

    const boot = progressPlans()
      .at(-1)
      ?.tasks.find((task) => task.task_id === "boot");
    expect(boot?.title).toContain("エラーらしい行が 1 行");
  });

  it("検査に失敗したら、検査を error にし、入れ替えのタスクは出さない", () => {
    deploy({ FAKE_TEST_FAIL: "1" });

    const final = progressPlans().at(-1);
    expect(statuses(final)).toEqual({ check: "error" });
    expect(final?.title).toContain("検査に失敗");
  });

  it("新しいリリースが起動しなければ、戻している途中を見せてから、戻したことを見出しで伝える", () => {
    givenPreviousRelease();

    deploy({ FAKE_BROKEN_SHA: NEW_SHA });

    const plans = progressPlans();
    expect(plans.map(statuses)).toContainEqual({ check: "complete", switch: "complete", boot: "error", rollback: "in_progress" });
    const final = plans.at(-1);
    expect(statuses(final)).toEqual({ check: "complete", switch: "complete", boot: "error", rollback: "complete" });
    expect(final?.tasks.find((task) => task.task_id === "rollback")?.title).toContain("bbbbbbbb");
    expect(final?.title).toContain("前のリリース");
  });

  it("前のリリースも起動しなければ、戻すタスクを error にし、見出しで壊れたことを伝える", () => {
    givenPreviousRelease();

    deploy({ FAKE_BROKEN_SHA: `${NEW_SHA} ${OLD_SHA}` });

    const final = progressPlans().at(-1);
    expect(statuses(final)).toEqual({ check: "complete", switch: "complete", boot: "error", rollback: "error" });
    expect(final?.title).toContain("🚨");
  });

  it("戻せる前のリリースがなく起動しなければ、起動確認を error にし、見出しで壊れたことを伝える", () => {
    deploy({ FAKE_BROKEN_SHA: NEW_SHA });

    const final = progressPlans().at(-1);
    expect(statuses(final)).toEqual({ check: "complete", switch: "complete", boot: "error" });
    expect(final?.title).toContain("🚨");
  });

  it("中断されたら、進行中だったタスクを error にし、見出しで中断を伝える", () => {
    deploy({ FAKE_TERM_DEPLOY: "1" });

    const final = progressPlans().at(-1);
    expect(statuses(final)).toEqual({ check: "error" });
    expect(final?.title).toContain("中断");
  });

  it("Slack がブロックを受け付けなければ、text だけで送り直して進み具合を伝え続ける", () => {
    const result = deploy({ FAKE_BLOCKS_REJECTED: "1" });

    expect(result.exitCode).toBe(0);
    const textOnly = slackCalls().filter((call) => call.fields.blocks === undefined && call.fields.thread_ts === undefined);
    expect(textOnly[0]?.method).toBe("chat.postMessage");
    expect(textOnly.at(-1)?.fields.ts).toBe(PROGRESS_TS);
    expect(textOnly.at(-1)?.fields.text).toContain("✅");
  });

  it("書き換えでブロックを受け付けなければ、空のブロックと text で書き換え、古い plan を残さない", () => {
    const result = deploy({ FAKE_BLOCKS_REJECTED: "update" });

    expect(result.exitCode).toBe(0);
    const updates = slackCalls().filter((call) => call.method === "chat.update" && call.fields.ts === PROGRESS_TS);
    expect(updates.some((call) => call.fields.blocks === "[]")).toBe(true);
    expect(updates.at(-1)?.fields.blocks).toBeUndefined();
    expect(updates.at(-1)?.fields.text).toContain("✅");
  });
});

describe("banto-deploy のログの途中経過", () => {

  it("検査のあいだ、スレッドの 1 通を書き換えて検査ログの末尾を出し、終わったら最終の末尾にする", () => {
    const result = deploy({ FAKE_TEST_OUTPUT: "(pass) 12 件目を実行中", FAKE_WAIT_FOR_CHECK_LOG: "12 件目を実行中" });

    expect(result.exitCode).toBe(0);
    const checkLog = threadMessages().find((history) => history.some((text) => text.includes("12 件目を実行中")));
    expect(checkLog?.length).toBeGreaterThanOrEqual(3);
    expect(checkLog?.at(-1)).toContain("検査ログの末尾");
    expect(checkLog?.at(-1)).toContain("12 件目を実行中");
  });

  it("起動を確かめるあいだも、スレッドの 1 通を書き換えて起動後のログを出す", () => {
    const result = deploy({ FAKE_JOURNAL: "Slack に接続しています\n", FAKE_WAIT_FOR_BOOT_LOG: "Slack に接続しています" });

    expect(result.exitCode).toBe(0);
    const bootLog = threadMessages().find((history) => history.some((text) => text.includes("Slack に接続しています")));
    expect(bootLog?.length).toBeGreaterThanOrEqual(3);
    expect(bootLog?.at(-1)).toContain("末尾 40 行");
  });

  it("途中の書き換えでも、トークンらしい文字列と環境変数の秘匿値を伏せる", () => {
    const result = deploy({
      BANTO_SLACK_APP_TOKEN: "plain-looking-app-secret",
      FAKE_TEST_OUTPUT: "テスト実行中 token=xoxb-1234-5678-abcdEFGH plain-looking-app-secret",
      FAKE_WAIT_FOR_CHECK_LOG: "テスト実行中",
    });

    expect(result.exitCode).toBe(0);
    const allTexts = threadMessages().flat().join("\n");
    expect(allTexts).toContain("テスト実行中 token=[伏せました] [伏せました]");
    expect(allTexts).not.toContain("xoxb-1234");
    expect(allTexts).not.toContain("plain-looking-app-secret");
  });

  it("書いている途中の最後の行は、途中の書き換えに出さない", () => {
    const result = deploy({
      BANTO_SLACK_APP_TOKEN: "plain-looking-app-secret",
      FAKE_TEST_OUTPUT: "テスト実行中",
      FAKE_TEST_PARTIAL: "接続します plain-l",
      FAKE_TEST_PARTIAL_REST: "ooking-app-secret",
      FAKE_WAIT_FOR_CHECK_LOG: "テスト実行中",
    });

    expect(result.exitCode).toBe(0);
    const checkLog = threadMessages().find((history) => history.some((text) => text.includes("テスト実行中")));
    const midway = checkLog?.filter((text) => text.includes("途中")) ?? [];
    expect(midway.some((text) => text.includes("テスト実行中"))).toBe(true);
    expect(midway.join("\n")).not.toContain("plain-l");
    expect(checkLog?.at(-1)).toContain("接続します [伏せました]");
  });
});

describe("banto-deploy が途中で止まったとき", () => {
  function lastProgress() {
    return slackCalls()
      .filter((call) => call.method === "chat.update" && call.fields.ts === PROGRESS_TS)
      .at(-1)?.fields.text;
  }

  it("思わぬ失敗で抜けたら、進み具合の投稿を中断されたと書き換える", () => {
    const result = deploy({ FAKE_RESTART_FAILS: "1" });

    expect(result.exitCode).not.toBe(0);
    expect(lastProgress()).toContain("⏹");
    expect(lastProgress()).toContain("中断されました");
  });

  it("TERM で止められたら、進み具合の投稿を中断されたと書き換える", () => {
    const result = deploy({ FAKE_TERM_DEPLOY: "1" });

    expect(result.exitCode).not.toBe(0);
    expect(lastProgress()).toContain("⏹");
    expect(lastProgress()).toContain("中断されました");
  });
});

describe("banto-deploy の最終のログの届け方", () => {
  it("最終の書き換えを Slack が受け付けなければ、最終のログを新しくスレッドに投稿する", () => {
    const result = deploy({ FAKE_TEST_OUTPUT: "(pass) 最後のテスト", FAKE_FINAL_UPDATE_FAILS: "1" });

    expect(result.exitCode).toBe(0);
    const posted = slackCalls()
      .filter((call) => call.method === "chat.postMessage" && call.fields.thread_ts === PROGRESS_TS)
      .map((call) => call.fields.text ?? "");
    expect(posted).toContainEqual(expect.stringContaining("検査ログの末尾"));
    expect(posted).toContainEqual(expect.stringContaining("末尾 40 行"));
  });
});

describe("banto-deploy の Slack への送り方", () => {
  it("Bot トークンを curl の引数に載せず、標準入力からヘッダとして渡す", () => {
    deploy();

    const calls = slackCalls();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.args.some((arg) => arg.includes("xoxb-test"))).toBe(false);
      expect(call.stdin).toBe("Authorization: Bearer xoxb-test");
    }
  });
});

describe("banto-deploy の秘匿値の伏せ方", () => {
  it("環境変数の秘匿値は、先頭 8 文字以上が一致する部分も伏せる", () => {
    deploy({
      BANTO_SLACK_APP_TOKEN: "plain-looking-app-secret",
      FAKE_JOURNAL: "途中で切れた値 plain-looking-ap\n",
    });

    const detail = threadText();
    expect(detail).not.toContain("plain-looking");
    expect(detail).toContain("途中で切れた値 [伏せました]");
  });

  it("先頭 7 文字までしか一致しない部分は伏せない", () => {
    deploy({
      BANTO_SLACK_APP_TOKEN: "plain-looking-app-secret",
      FAKE_JOURNAL: "plain-l だけなら伏せない\n",
    });

    expect(threadText()).toContain("plain-l だけなら伏せない");
  });
});

function deployResult(): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(join(state, "deploy-result.json"), "utf8"));
  } catch {
    return undefined;
  }
}

describe("banto-deploy が本体に残す結果", () => {
  it("入れ替えて起動を確かめられたら、deployed と、いま動いている sha を残す", () => {
    deploy();

    expect(deployResult()).toMatchObject({ sha: NEW_SHA, outcome: "deployed", running: NEW_SHA });
  });

  it("検査に失敗したら、check-failed と、入れ替えなかった今のリリースの sha を残す", () => {
    givenPreviousRelease();

    deploy({ FAKE_TEST_FAIL: "1" });

    expect(deployResult()).toMatchObject({ sha: NEW_SHA, outcome: "check-failed", running: OLD_SHA });
  });

  it("新しいリリースが起動せず前に戻したら、rolled-back と、戻した先の sha を残す", () => {
    givenPreviousRelease();

    deploy({ FAKE_BROKEN_SHA: NEW_SHA });

    expect(deployResult()).toMatchObject({ sha: NEW_SHA, outcome: "rolled-back", running: OLD_SHA });
  });

  it("新しいリリースも前のリリースも起動しなければ、broken を残し、動いている sha は空にする", () => {
    deploy({ FAKE_BROKEN_SHA: NEW_SHA });

    expect(deployResult()).toMatchObject({ sha: NEW_SHA, outcome: "broken", running: "" });
  });

  it("結果には終わった時刻を ISO 8601 で残す", () => {
    deploy();

    expect(String(deployResult()?.finishedAt)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("前のデプロイの結果が残っていても、始めるときに消す", () => {
    writeFileSync(join(state, "deploy-result.json"), JSON.stringify({ sha: OLD_SHA, outcome: "deployed", running: OLD_SHA }));

    deploy({ FAKE_TERM_DEPLOY: "1" });

    expect(deployResult()).toBeUndefined();
  });
});

describe("banto-deploy@.service", () => {
  it("監督役がどこかで止まっても終わらせるよう、起動にかける時間に上限がある", () => {
    const unit = readFileSync(resolve(import.meta.dir, "../../deploy/systemd/banto-deploy@.service"), "utf8");

    expect(unit).toMatch(/^TimeoutStartSec=(?!infinity)\S+$/m);
  });
});
