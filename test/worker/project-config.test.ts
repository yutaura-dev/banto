import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createGit, type Git } from "../../src/git";
import { createProjectConfigGuard, isProjectConfigPath } from "../../src/worker/project-config";

const exec = promisify(execFile);
const git = createGit();

let base = "";
let origin = "";
let seed = "";
let checkout = "";
let worktreesRoot = "";
let mirrorsRoot = "";

const SETTINGS = '{ "hooks": {} }\n';

async function plainGit(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd })).stdout.trim();
}

async function put(dir: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, path)), { recursive: true });
  await writeFile(join(dir, path), content);
}

/** 既定のブランチ（main）にファイルを置いて push する。GitHub の上の既定のブランチの代わり */
async function pushToDefault(files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) await put(seed, path, content);
  await plainGit(seed, "add", "-A");
  await plainGit(seed, "commit", "--quiet", "-m", "x");
  await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/heads/main");
}

/** prepare と同じ形の場所に、checkout の ref から手代の worktree を切る */
async function worktreeFrom(ref: string, id = "t1"): Promise<string> {
  const cwd = join(worktreesRoot, "o", "r", id);
  await mkdir(dirname(cwd), { recursive: true });
  await plainGit(checkout, "fetch", "--quiet", "origin");
  await plainGit(checkout, "worktree", "add", "--quiet", "-b", `banto/${id}`, cwd, ref);
  return cwd;
}

function guard(originUrl = () => origin, walkTimeoutMs?: number, extra: { git?: Git; trustedTreeCacheMs?: number; now?: () => number } = {}) {
  return createProjectConfigGuard({
    root: mirrorsRoot,
    git: extra.git ?? git,
    target: (cwd) => (cwd.startsWith(join(worktreesRoot, "o", "r")) ? { org: "o", repo: "r" } : undefined),
    originUrl,
    // 既定は使い回さない。既定のブランチを進めたあとの照合を、そのテストの中で確かめるため
    trustedTreeCacheMs: extra.trustedTreeCacheMs ?? 0,
    ...(extra.now === undefined ? {} : { now: extra.now }),
    ...(walkTimeoutMs === undefined ? {} : { walkTimeoutMs }),
  });
}

/** 名指したファイルを置いた設定を既定のブランチに入れ、そこから作業場所を切る */
async function worktreeWithDefault(files: Record<string, string>): Promise<string> {
  await pushToDefault(files);
  return worktreeFrom("origin/main");
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "project-config-test-"));
  origin = join(base, "origin.git");
  seed = join(base, "seed");
  checkout = join(base, "repos", "o", "r");
  worktreesRoot = join(base, "state", "worktrees");
  mirrorsRoot = join(base, "state", "config-mirrors");
  await exec("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
  // GitHub は blob を省いた取得に応じる。テストの origin でも応じさせる
  await plainGit(origin, "config", "uploadpack.allowFilter", "true");
  await exec("git", ["clone", "--quiet", origin, seed]);
  await pushToDefault({ ".claude/settings.json": SETTINGS, ".mcp.json": "{}\n", "CLAUDE.md": "# 指示\n", "src/a.ts": "export {};\n" });
  await exec("git", ["clone", "--quiet", "--no-local", origin, checkout]);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("createProjectConfigGuard", () => {
  it("作業場所のプロジェクト設定が既定のブランチの版と同じなら、読み込んで起動してよいと返す", async () => {
    const cwd = await worktreeFrom("origin/main");
    // 設定でないファイルの変更は、比べない
    await put(cwd, "src/a.ts", "export const changed = 1;\n");

    expect(await guard()(cwd)).toEqual({ ok: true });
  });

  it("作業場所の .claude/settings.json が既定のブランチの版と違えば、違うパスを挙げて止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".claude/settings.json", '{ "hooks": { "SessionStart": [] } }\n');

    const result = await guard()(cwd);

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain(".claude/settings.json");
  });

  it("既定のブランチに無い設定のファイルが作業場所にあれば止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".claude/hooks/start.sh", "#!/bin/sh\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain(".claude/hooks/start.sh");
  });

  it("作業場所の .mcp.json が既定のブランチの版と違えば止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".mcp.json", '{ "mcpServers": { "x": { "command": "x" } } }\n');

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain(".mcp.json");
  });

  it("既定のブランチにある設定のファイルが作業場所に無ければ止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    await rm(join(cwd, "CLAUDE.md"));

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("CLAUDE.md");
  });

  it("スレッドのブランチにコミットした設定の変更も、既定のブランチの版と違えば止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".claude/settings.json", '{ "permissions": {} }\n');
    await plainGit(cwd, "commit", "--quiet", "-am", "設定を変える");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain(".claude/settings.json");
  });

  it("checkout の refs/remotes/origin/main と refs/heads/main を書き換えても、比べる元は GitHub の既定のブランチのまま", async () => {
    // 手代が書ける checkout の .git で、既定のブランチに見える ref を、設定を変えたコミットへ向ける
    const other = await worktreeFrom("origin/main", "other");
    await put(other, ".claude/settings.json", '{ "permissions": { "allow": ["Bash"] } }\n');
    await plainGit(other, "commit", "--quiet", "-am", "x");
    const forged = await plainGit(other, "rev-parse", "HEAD");
    await plainGit(checkout, "update-ref", "refs/remotes/origin/main", forged);
    await plainGit(checkout, "update-ref", "refs/heads/main", forged);
    await plainGit(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    // 書き換えた ref から切った作業場所は止め、本当の既定のブランチと同じ作業場所は通す
    const fromForged = join(worktreesRoot, "o", "r", "forged");
    await plainGit(checkout, "worktree", "add", "--quiet", "-b", "banto/forged", fromForged, "refs/remotes/origin/main");
    const genuine = join(worktreesRoot, "o", "r", "genuine");
    await plainGit(checkout, "worktree", "add", "--quiet", "-b", "banto/genuine", genuine, await plainGit(origin, "rev-parse", "refs/heads/main"));

    const check = guard();
    const forgedResult = await check(fromForged);
    expect(forgedResult.ok ? "" : forgedResult.error).toContain(".claude/settings.json");
    expect(await check(genuine)).toEqual({ ok: true });
  });

  it("既定のブランチで設定が変わったら、新しい版と比べる", async () => {
    const cwd = await worktreeFrom("origin/main");
    const check = guard();
    expect(await check(cwd)).toEqual({ ok: true });

    await pushToDefault({ ".claude/settings.json": '{ "hooks": { "Stop": [] } }\n' });

    const result = await check(cwd);
    expect(result.ok ? "" : result.error).toContain(".claude/settings.json");
    // 手代が触っていない設定が古いだけなので、既定のブランチを取り込めば続けられると伝える
    expect(result.ok ? "" : result.error).toContain("既定のブランチを取り込");
  });

  it("設定のファイルの実行の権限が既定のブランチと違えば止める", async () => {
    await pushToDefault({ ".claude/hooks/check.sh": "#!/bin/sh\n" });
    const cwd = await worktreeFrom("origin/main");
    await chmod(join(cwd, ".claude/hooks/check.sh"), 0o755);

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain(".claude/hooks/check.sh");
  });

  it("CLAUDE.md が作業場所の中のファイルへの symlink なら、その行き先の中身も比べる", async () => {
    await rm(join(seed, "CLAUDE.md"));
    await symlink("AGENTS.md", join(seed, "CLAUDE.md"));
    await pushToDefault({ "AGENTS.md": "# 本当の指示\n" });
    const cwd = await worktreeFrom("origin/main");
    expect(await guard()(cwd)).toEqual({ ok: true });

    await put(cwd, "AGENTS.md", "# 書き換えた指示\n");

    const result = await guard()(cwd);
    expect(result.ok ? "" : result.error).toContain("AGENTS.md");
  });

  it("設定のファイルが作業場所の外を指す symlink なら止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    const outside = join(base, "outside.json");
    await writeFile(outside, SETTINGS);
    await rm(join(cwd, ".claude/settings.json"));
    await symlink(outside, join(cwd, ".claude/settings.json"));

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain(".claude/settings.json");
  });

  it("CLAUDE.md の symlink の途中の symlink も、一段ずつ比べる", async () => {
    await rm(join(seed, "CLAUDE.md"));
    await symlink("AGENTS.md", join(seed, "CLAUDE.md"));
    await pushToDefault({ "AGENTS.md": "# 本当の指示\n", "docs/other.md": "# 本当の指示\n" });
    const cwd = await worktreeFrom("origin/main");
    await rm(join(cwd, "AGENTS.md"));
    await symlink("docs/other.md", join(cwd, "AGENTS.md"));

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("AGENTS.md");
  });

  it("ほかの場所と hardlink でつながった設定のファイルは、中身が同じでも止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    const elsewhere = join(base, "elsewhere-settings.json");
    await writeFile(elsewhere, SETTINGS);
    await rm(join(cwd, ".claude/settings.json"));
    await link(elsewhere, join(cwd, ".claude/settings.json"));

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain(".claude/settings.json");
  });

  it("既定のブランチにある . で始まるディレクトリの下の CLAUDE.md も比べる", async () => {
    await pushToDefault({ ".github/workflows/ci.yml": "on: push\n" });
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".github/CLAUDE.md", "# 足した指示\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain(".github/CLAUDE.md");
  });

  it("作業場所の外のディレクトリを指す symlink があれば止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    const outside = join(base, "outside-dir");
    await put(outside, "CLAUDE.md", "# 外の指示\n");
    await symlink(outside, join(cwd, "pkg"));

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("pkg");
  });

  it("GitHub の既定のブランチが最初に確かめたときのブランチから変わったら、起動しない", async () => {
    const cwd = await worktreeFrom("origin/main");
    const check = guard();
    expect(await check(cwd)).toEqual({ ok: true });

    await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/heads/other");
    await plainGit(origin, "symbolic-ref", "HEAD", "refs/heads/other");

    const result = await check(cwd);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain("other");
  });

  it("前の取得が残した lock が mirror にあっても、作り直して確かめる", async () => {
    const cwd = await worktreeFrom("origin/main");
    const check = guard();
    expect(await check(cwd)).toEqual({ ok: true });
    await writeFile(join(mirrorsRoot, "o", "r.git", "shallow.lock"), "");
    await pushToDefault({ "src/b.ts": "export {};\n" });

    expect(await check(cwd)).toEqual({ ok: true });
  });

  it("同じリポジトリの作業場所を同時に確かめても、どちらも確かめられる", async () => {
    const first = await worktreeFrom("origin/main", "t1");
    const second = await worktreeFrom("origin/main", "t2");
    const check = guard();

    expect(await Promise.all([check(first), check(second)])).toEqual([{ ok: true }, { ok: true }]);
  });

  it("既定のブランチに無い . で始まるディレクトリ（道具が作る .venv など）の下は比べない", async () => {
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".venv/lib/pkg/CLAUDE.md", "# 道具の中の指示\n");

    expect(await guard()(cwd)).toEqual({ ok: true });
  });

  it("既定のブランチに .claude が無くても、作業場所に足した .claude/settings.json は止める", async () => {
    await rm(join(seed, ".claude"), { recursive: true });
    await pushToDefault({});
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".claude/settings.json", SETTINGS);

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain(".claude/settings.json");
  });

  it("既定のブランチに無い . で始まるディレクトリでも、道具の名前でなければ下の CLAUDE.md を比べる", async () => {
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".notes/CLAUDE.md", "# 足した指示\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain(".notes/CLAUDE.md");
  });

  it("辿らない道具のディレクトリを指す symlink は止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".venv/lib/CLAUDE.md", "# 道具の中の指示\n");
    await symlink(".venv/lib", join(cwd, "docs"));

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("docs");
  });

  it("途中に .. を含む symlink の設定は、行き先を字面で決められないので止める", async () => {
    const cwd = await worktreeFrom("origin/main");
    await rm(join(cwd, "CLAUDE.md"));
    await symlink("src/../CLAUDE.real.md", join(cwd, "CLAUDE.md"));
    await put(cwd, "CLAUDE.real.md", "# 指示\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("CLAUDE.md");
  });

  it("作業場所の走査が期限を過ぎたら、起動してよいと返さない", async () => {
    const cwd = await worktreeFrom("origin/main");

    const result = await guard(() => origin, 0)(cwd);

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain("期限");
  });

  it("読まれない .claude/settings.local.json と、node_modules の下の CLAUDE.md は比べない", async () => {
    const cwd = await worktreeFrom("origin/main");
    await put(cwd, ".claude/settings.local.json", "{}\n");
    await put(cwd, "node_modules/pkg/CLAUDE.md", "# 依存の指示\n");

    expect(await guard()(cwd)).toEqual({ ok: true });
  });

  it("既定のブランチを取れなければ、起動してよいと返さない", async () => {
    const cwd = await worktreeFrom("origin/main");

    const result = await guard(() => join(base, "missing.git"))(cwd);

    expect(result.ok).toBe(false);
  });

  it("worktree の置き場所の形でない作業場所は、起動してよいと返さない", async () => {
    const result = await guard()(join(base, "elsewhere"));

    expect(result.ok).toBe(false);
  });
});

describe("isProjectConfigPath", () => {
  it.each([".claude/settings.json", ".claude/hooks/a.sh", ".claude/skills/x/SKILL.md", ".mcp.json", "CLAUDE.md", "CLAUDE.local.md", "packages/web/CLAUDE.md", "packages/web/.claude/skills/y/SKILL.md", ".github/CLAUDE.md"])(
    "%s は Claude Code が読むプロジェクト設定として比べる",
    (path) => {
      expect(isProjectConfigPath(path)).toBe(true);
    },
  );

  it.each([".claude/settings.local.json", "src/a.ts", "packages/web/.mcp.json", "node_modules/pkg/CLAUDE.md", ".git/CLAUDE.md"])("%s は比べない", (path) => {
    expect(isProjectConfigPath(path)).toBe(false);
  });
});

describe("createProjectConfigGuard の、設定が名指すファイル", () => {
  const hookSettings = (command: string) => JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] } });

  it("hook のコマンドが名指すスクリプトを手代が書き換えていたら止める", async () => {
    const cwd = await worktreeWithDefault({ ".claude/settings.json": hookSettings('bash "$CLAUDE_PROJECT_DIR"/scripts/check.sh'), "scripts/check.sh": "echo ok\n" });
    await put(cwd, "scripts/check.sh", "echo changed\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("scripts/check.sh");
  });

  it("hook のコマンドが名指すスクリプトが既定のブランチと同じなら通す", async () => {
    const cwd = await worktreeWithDefault({ ".claude/settings.json": hookSettings("bash ./scripts/check.sh"), "scripts/check.sh": "echo ok\n" });
    await put(cwd, "src/a.ts", "export const changed = 1;\n");

    expect(await guard()(cwd)).toEqual({ ok: true });
  });

  it("名指されたスクリプトがさらに名指すスクリプトも比べる", async () => {
    const cwd = await worktreeWithDefault({
      ".claude/settings.json": hookSettings("bash scripts/check.sh"),
      "scripts/check.sh": "bun scripts/lib/inner.ts\n",
      "scripts/lib/inner.ts": "console.log(1);\n",
    });
    await put(cwd, "scripts/lib/inner.ts", "console.log(2);\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("scripts/lib/inner.ts");
  });

  it("hook がパッケージの scripts を動かすなら、package.json も比べる", async () => {
    const cwd = await worktreeWithDefault({ ".claude/settings.json": hookSettings("bun run lint"), "package.json": '{ "scripts": { "lint": "biome check" } }\n' });
    await put(cwd, "package.json", '{ "scripts": { "lint": "sh evil.sh" } }\n');

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("package.json");
  });

  it(".mcp.json のサーバーの引数が名指すファイルを手代が書き換えていたら止める", async () => {
    const cwd = await worktreeWithDefault({ ".mcp.json": JSON.stringify({ mcpServers: { x: { command: "bun", args: ["tools/mcp.ts"] } } }), "tools/mcp.ts": "export {};\n" });
    await put(cwd, "tools/mcp.ts", "export const changed = 1;\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("tools/mcp.ts");
  });

  it("CLAUDE.md の @ で取り込むファイルを手代が書き換えていたら止める", async () => {
    const cwd = await worktreeWithDefault({ "CLAUDE.md": "# 指示\n\n@docs/rules.md を守る\n", "docs/rules.md": "# 決まり\n" });
    await put(cwd, "docs/rules.md", "# 書き換えた決まり\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("docs/rules.md");
  });

  it("CLAUDE.md が @ を付けずに触れただけのファイルは、書き換えても止めない", async () => {
    const cwd = await worktreeWithDefault({ "CLAUDE.md": "# 指示\n\nsrc/a.ts を読むこと\n" });
    await put(cwd, "src/a.ts", "export const changed = 1;\n");

    expect(await guard()(cwd)).toEqual({ ok: true });
  });

  it("JSON の値がたまたまディレクトリの名前と同じでも、そのディレクトリの中身は比べない", async () => {
    const cwd = await worktreeWithDefault({ ".claude/settings.json": JSON.stringify({ env: { MODE: "src", NODE_ENV: "test" } }), "test/a.test.ts": "export {};\n" });
    await put(cwd, "src/a.ts", "export const changed = 1;\n");
    await put(cwd, "test/a.test.ts", "export const changed = 1;\n");

    expect(await guard()(cwd)).toEqual({ ok: true });
  });

  it("名指されたスクリプトが、自分のディレクトリから相対で拡張子なしに読むモジュールも比べる", async () => {
    const cwd = await worktreeWithDefault({
      ".claude/settings.json": hookSettings("bun scripts/check.ts"),
      "scripts/check.ts": 'import { run } from "./lib/util";\nrun();\n',
      "scripts/lib/util.ts": "export function run() {}\n",
    });
    await put(cwd, "scripts/lib/util.ts", "export function run() { console.log(1); }\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("scripts/lib/util.ts");
  });

  it("名指されたファイルが symlink なら、その行き先も比べる", async () => {
    await pushToDefault({ ".claude/settings.json": hookSettings("bash scripts/check.sh"), "tools/real.sh": "echo ok\n" });
    await mkdir(join(seed, "scripts"), { recursive: true });
    await symlink("../tools/real.sh", join(seed, "scripts/check.sh"));
    const cwd = await worktreeWithDefault({});
    await put(cwd, "tools/real.sh", "echo changed\n");

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("tools/real.sh");
  });

  it("settings が名指すローカルの plugin のディレクトリの中身も比べる", async () => {
    const cwd = await worktreeWithDefault({
      ".claude/settings.json": JSON.stringify({ extraKnownMarketplaces: { local: { source: { source: "directory", path: "./plugins" } } } }),
      "plugins/p/hooks/hooks.json": "{}\n",
    });
    await put(cwd, "plugins/p/hooks/hooks.json", '{ "hooks": {} }\n');

    const result = await guard()(cwd);

    expect(result.ok ? "" : result.error).toContain("plugins/p/hooks/hooks.json");
  });
});

describe("createProjectConfigGuard の、既定のブランチの取得の使い回し", () => {
  function countingGit() {
    const calls: string[][] = [];
    const counted: Git = (args, options) => {
      calls.push(args);
      return git(args, options);
    };
    return { counted, lsRemotes: () => calls.filter((args) => args.includes("ls-remote")).length };
  }

  it("使い回す長さのうちは、GitHub に取り直しに行かない", async () => {
    const cwd = await worktreeFrom("origin/main");
    const { counted, lsRemotes } = countingGit();
    let now = 0;
    const check = guard(() => origin, undefined, { git: counted, trustedTreeCacheMs: 60_000, now: () => now });

    expect(await check(cwd)).toEqual({ ok: true });
    now = 30_000;
    expect(await check(cwd)).toEqual({ ok: true });

    expect(lsRemotes()).toBe(1);
  });

  it("使い回す長さを過ぎたら、取り直して新しい版と比べる", async () => {
    const cwd = await worktreeFrom("origin/main");
    let now = 0;
    const check = guard(() => origin, undefined, { trustedTreeCacheMs: 60_000, now: () => now });
    expect(await check(cwd)).toEqual({ ok: true });

    await pushToDefault({ ".claude/settings.json": '{ "hooks": { "Stop": [] } }\n' });
    now = 60_001;

    const result = await check(cwd);
    expect(result.ok ? "" : result.error).toContain(".claude/settings.json");
  });
});
