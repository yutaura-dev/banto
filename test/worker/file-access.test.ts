import { describe, expect, it } from "bun:test";
import { mainPermissionSettings, SECRET_ENV_FILE_PATTERN, workerPermissionSettings } from "../../src/worker/file-access";

describe("workerPermissionSettings", () => {
  const settings = workerPermissionSettings({ reposRoot: "/home/someone/work", home: "/home/someone", bashSandboxed: false });

  it(".env*.local を読むことも書き換えることも拒む", () => {
    expect(settings.permissions.deny).toEqual(["Read(//**/.env*.local)", "Edit(//**/.env*.local)"]);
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
    const normalized = workerPermissionSettings({ reposRoot: "/home/someone/work/", home: "/home/someone/../someone", bashSandboxed: false });
    expect(normalized.permissions.blockReadsExemptPaths?.[0]).toBe("/home/someone/work");
    expect(normalized.permissions.blockReadsExemptPaths?.[1]).toBe("/home/someone/.claude/skills");
  });
});

describe("workerPermissionSettings（Bash が sandbox の中で動くとき）", () => {
  const settings = workerPermissionSettings({ reposRoot: "/home/someone/work", home: "/home/someone", bashSandboxed: true });

  it("シェルのコマンドは縛らず、ファイルの道具の読み込みだけを作業ディレクトリと読んでよい場所に限る", () => {
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBeUndefined();
    expect(settings.permissions.blockFileToolReadsOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.blockReadsExemptPaths).toEqual([
      "/home/someone/work",
      "/home/someone/.claude/skills",
      "/home/someone/.claude/plugins",
    ]);
  });

  it("ファイルの道具の書き込みの制限と、.env*.local の deny はそのまま残す", () => {
    expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.deny).toEqual(["Read(//**/.env*.local)", "Edit(//**/.env*.local)"]);
  });
});

describe("workerPermissionSettings（Bash が sandbox の外で動くとき）", () => {
  it("シェルのコマンドの読み込みも縛ったままにする", () => {
    const settings = workerPermissionSettings({ reposRoot: "/home/someone/work", home: "/home/someone", bashSandboxed: false });
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.blockFileToolReadsOutsideWorkingDirectories).toBeUndefined();
  });
});

describe("mainPermissionSettings", () => {
  const settings = mainPermissionSettings({
    stateDir: "/home/someone/.local/state/banto",
    supervisorDir: "/home/someone/.local/state/banto/supervisor",
    installDir: "/home/someone/.local/state/banto",
    configDir: "/home/someone/.config/banto",
    unitsDirs: ["/home/someone/.config/systemd/user", "/home/someone/.config/systemd/user.control", "/home/someone/.local/share/systemd/user"],
    reposRoot: "/home/someone/work",
    mainCwd: "/home/someone/.local/state/banto/main",
    home: "/home/someone",
    configHome: "/home/someone/.xdg-config",
  });

  it("チーフにも .env*.local を読ませず、書き換えさせない", () => {
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Read(//**/.env*.local)", "Edit(//**/.env*.local)"]));
  });

  it("banto の状態ファイル（state の直下の JSON と書きかけの一時ファイル）を Edit でも Write でも書き換えさせない", () => {
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining([
        "Edit(//home/someone/.local/state/banto/*.json)",
        "Write(//home/someone/.local/state/banto/*.json)",
        "Edit(//home/someone/.local/state/banto/*.json.tmp)",
        "Write(//home/someone/.local/state/banto/*.json.tmp)",
      ]),
    );
  });

  it("監督役・監督役の bare repo・リリース・レビューの材料・担当の worktree の置き場を書き換えさせない", () => {
    for (const dir of ["supervisor", "source.git", "releases", "current", "review-mirrors", "reviews", "worktrees"]) {
      expect(settings.permissions.deny).toContain(`Edit(//home/someone/.local/state/banto/${dir}/**)`);
      expect(settings.permissions.deny).toContain(`Write(//home/someone/.local/state/banto/${dir}/**)`);
    }
  });

  it("秘匿値でない設定のファイルの置き場（state/settings）は、読むのは許し、書き換えは Edit でも Write でもさせない", () => {
    expect(settings.permissions.deny).toContain("Edit(//home/someone/.local/state/banto/settings/**)");
    expect(settings.permissions.deny).toContain("Write(//home/someone/.local/state/banto/settings/**)");
    expect(settings.permissions.deny.filter((rule) => rule.startsWith("Read(") && rule.includes("/.local/state/banto"))).toEqual([]);
  });

  it("人格ファイルの置き場（state/agents）に当たるルールを置かず、state の直下の状態ファイルは今までどおり拒む", () => {
    const rules = settings.permissions.deny;
    expect(rules.filter((rule) => rule.includes("/.local/state/banto/agents"))).toEqual([]);
    // `*` は `/` をまたがないので、state の直下の JSON のルールは agents/ の下に当たらない
    expect(rules).toContain("Edit(//home/someone/.local/state/banto/*.json)");
    expect(rules).toContain("Edit(//home/someone/.local/state/banto/worktrees/**)");
  });

  it("state を丸ごとは止めず、チーフの作業ディレクトリ（画像の置き場を含む）に当たるルールを置かない", () => {
    const rules = settings.permissions.deny.join("\n");
    expect(rules).not.toContain("/.local/state/banto/**");
    expect(rules).not.toContain("/main/**");
    expect(rules).not.toContain("/main/images");
  });

  it("banto や Claude Code が sandbox の外で実行に使う設定（checkout の .git、Claude Code と git の設定）を書き換えさせない", () => {
    for (const path of [
      "/home/someone/work/*/*/.git/**",
      "/home/someone/.local/state/banto/main/.claude/**",
      "/home/someone/.local/state/banto/main/.mcp.json",
      "/home/someone/.claude/**",
      "/home/someone/.claude.json",
      "/home/someone/.gitconfig",
      "/home/someone/.config/git/**",
      "/home/someone/.xdg-config/git/**",
    ]) {
      expect(settings.permissions.deny).toContain(`Edit(/${path})`);
      expect(settings.permissions.deny).toContain(`Write(/${path})`);
    }
  });

  it("systemd のユーザー unit の置き場を、どの検索パスでも書き換えさせない", () => {
    for (const dir of ["/home/someone/.config/systemd/user", "/home/someone/.config/systemd/user.control", "/home/someone/.local/share/systemd/user"]) {
      expect(settings.permissions.deny).toContain(`Edit(/${dir}/**)`);
      expect(settings.permissions.deny).toContain(`Write(/${dir}/**)`);
    }
  });

  it("unit が起こす bun とリリースの置き場を、state とは別に、unit と同じ場所で止める", () => {
    const moved = mainPermissionSettings({
      stateDir: "/srv/banto",
      supervisorDir: "/home/someone/.local/state/banto/supervisor",
      installDir: "/home/someone/.local/state/banto",
      configDir: "/home/someone/.config/banto",
      unitsDirs: [],
      reposRoot: "/w",
      mainCwd: "/srv/banto/main",
      home: "/home/someone",
      configHome: "/home/someone/.config",
    });
    for (const dir of ["tools", "current", "releases"]) {
      expect(moved.permissions.deny).toContain(`Edit(//home/someone/.local/state/banto/${dir}/**)`);
    }
  });

  it("プロセスの環境（/proc）を Read で読ませない", () => {
    expect(settings.permissions.deny).toContain("Read(//proc/**)");
  });

  it("banto の env ファイルの置き場を、読ませも書き換えさせもしない", () => {
    expect(settings.permissions.deny).toContain("Read(//home/someone/.config/banto/**)");
    expect(settings.permissions.deny).toContain("Edit(//home/someone/.config/banto/**)");
    expect(settings.permissions.deny).toContain("Write(//home/someone/.config/banto/**)");
  });

  it("XDG_CONFIG_HOME を変えても、unit が %h で決め打ちしている env ファイルの置き場を読ませない", () => {
    const moved = mainPermissionSettings({
      stateDir: "/srv/banto",
      supervisorDir: "/srv/banto/supervisor",
      installDir: "/srv/banto",
      configDir: "/home/someone/.xdg-config/banto",
      unitsDirs: [],
      reposRoot: "/w",
      mainCwd: "/srv/banto/main",
      home: "/home/someone",
      configHome: "/home/someone/.xdg-config",
    });
    expect(moved.permissions.deny).toContain("Read(//home/someone/.xdg-config/banto/**)");
    expect(moved.permissions.deny).toContain("Read(//home/someone/.config/banto/**)");
  });

  it("主人の checkout で Claude Code や direnv が sandbox の外で実行に使う設定を書き換えさせない", () => {
    for (const path of ["/home/someone/work/*/*/.claude/**", "/home/someone/work/*/*/.mcp.json", "/home/someone/work/*/*/.envrc"]) {
      expect(settings.permissions.deny).toContain(`Edit(/${path})`);
      expect(settings.permissions.deny).toContain(`Write(/${path})`);
    }
  });

  it("監督役が state の外にあるときは、その場所を止める", () => {
    const outside = mainPermissionSettings({ stateDir: "/srv/banto", supervisorDir: "/home/someone/.local/state/banto/supervisor", installDir: "/srv/banto", configDir: "/home/someone/.config/banto", unitsDirs: [], reposRoot: "/w", mainCwd: "/srv/banto/main", home: "/home/someone", configHome: "/home/someone/.config" });
    expect(outside.permissions.deny).toContain("Write(//home/someone/.local/state/banto/supervisor/**)");
    expect(outside.permissions.deny).not.toContain("Write(//srv/banto/supervisor/**)");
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
