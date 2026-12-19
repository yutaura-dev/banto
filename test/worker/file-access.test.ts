import { describe, expect, it } from "bun:test";
import { mainPermissionSettings, SECRET_ENV_FILE_PATTERN, workerPermissionSettings } from "../../src/worker/file-access";

const STATE_DIR = "/home/someone/.local/state/banto";

describe("workerPermissionSettings", () => {
  const settings = workerPermissionSettings({ reposRoot: "/home/someone/work", home: "/home/someone", stateDir: STATE_DIR, bashSandboxed: false });

  it(".env*.local を読むことも書き換えることも拒む", () => {
    expect(settings.permissions.deny).toContain("Read(//**/.env*.local)");
    expect(settings.permissions.deny).toContain("Edit(//**/.env*.local)");
  });

  it("banto の状態ファイル（approvals.json など）を、読むことも書き換えることも拒む", () => {
    expect(settings.permissions.deny).toContain("Read(//home/someone/.local/state/banto/*)");
    expect(settings.permissions.deny).toContain("Edit(//home/someone/.local/state/banto/*)");
    expect(settings.permissions.deny).toContain("Write(//home/someone/.local/state/banto/*)");
  });

  it("読んでよい場所に、banto の状態ファイルの置き場所を含めない", () => {
    const approvals = `${STATE_DIR}/approvals.json`;
    expect(settings.permissions.blockReadsExemptPaths?.some((path) => approvals.startsWith(`${path}/`))).toBe(false);
  });

  it("作業ディレクトリ（worktree）の外へのファイルの書き込みを拒む", () => {
    expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true);
  });

  it("作業ディレクトリの外の読み込みは、主人の作業場所と Claude Code の skill と plugin の置き場所だけに限る", () => {
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.blockReadsExemptPaths).toEqual([
      "/home/someone/work",
      "/home/someone/.claude/skills",
      "/home/someone/.claude/plugins",
    ]);
  });

  it("読んでよい場所をシェルのコマンドで読むときに主人へ尋ねないよう、Read の allow ルールも付ける", () => {
    expect(settings.permissions.allow).toEqual([
      "Read(//home/someone/work/**)",
      "Read(//home/someone/.claude/skills/**)",
      "Read(//home/someone/.claude/plugins/**)",
    ]);
  });

  it("末尾の区切りや .. を含む書き方でも、正規化した絶対パスにして渡す", () => {
    const normalized = workerPermissionSettings({ reposRoot: "/home/someone/work/", home: "/home/someone/../someone", stateDir: STATE_DIR, bashSandboxed: false });
    expect(normalized.permissions.blockReadsExemptPaths?.[0]).toBe("/home/someone/work");
    expect(normalized.permissions.blockReadsExemptPaths?.[1]).toBe("/home/someone/.claude/skills");
  });
});

describe("workerPermissionSettings（Bash が sandbox の中で動くとき）", () => {
  const settings = workerPermissionSettings({ reposRoot: "/home/someone/work", home: "/home/someone", stateDir: STATE_DIR, bashSandboxed: true });

  it("シェルのコマンドは縛らず、ファイルの道具の読み込みだけを作業ディレクトリと読んでよい場所に限る", () => {
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBeUndefined();
    expect(settings.permissions.blockFileToolReadsOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.blockReadsExemptPaths).toEqual([
      "/home/someone/work",
      "/home/someone/.claude/skills",
      "/home/someone/.claude/plugins",
    ]);
  });

  it("ファイルの道具の書き込みの制限と、.env*.local と状態ファイルの deny はそのまま残す", () => {
    expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.deny).toEqual(workerPermissionSettings({ reposRoot: "/home/someone/work", home: "/home/someone", stateDir: STATE_DIR, bashSandboxed: false }).permissions.deny);
  });
});

describe("workerPermissionSettings（Bash が sandbox の外で動くとき）", () => {
  it("シェルのコマンドの読み込みも縛ったままにする", () => {
    const settings = workerPermissionSettings({ reposRoot: "/home/someone/work", home: "/home/someone", stateDir: STATE_DIR, bashSandboxed: false });
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.blockFileToolReadsOutsideWorkingDirectories).toBeUndefined();
  });
});

describe("mainPermissionSettings", () => {
  const settings = mainPermissionSettings({ stateDir: STATE_DIR });

  it("番頭にも .env*.local を読ませず、書き換えさせない", () => {
    expect(settings.permissions.deny).toContain("Read(//**/.env*.local)");
    expect(settings.permissions.deny).toContain("Edit(//**/.env*.local)");
  });

  it("番頭に banto の状態ファイル（approvals.json など）を書き換えさせない", () => {
    expect(settings.permissions.deny).toContain("Edit(//home/someone/.local/state/banto/*)");
    expect(settings.permissions.deny).toContain("Write(//home/someone/.local/state/banto/*)");
  });

  it("番頭の作業ディレクトリ（状態の置き場所の下）は、状態ファイルの拒否に巻き込まない", () => {
    expect(settings.permissions.deny.some((rule) => rule.includes("/banto/**"))).toBe(false);
  });

  it("画像の置き場を含め、どこへの書き込みも allow で先に許さない", () => {
    expect(settings.permissions.allow).toBeUndefined();
  });
});

describe("SECRET_ENV_FILE_PATTERN", () => {
  it.each([".env.local", ".env.development.local", ".env.test.local"])("%s は秘匿のファイルとみなす", (name) => {
    expect(SECRET_ENV_FILE_PATTERN.test(name)).toBe(true);
  });

  it.each([".env", ".env.example", ".env.local.example", "env.local", "x.env.local"])("%s は秘匿のファイルとみなさない", (name) => {
    expect(SECRET_ENV_FILE_PATTERN.test(name)).toBe(false);
  });
});
