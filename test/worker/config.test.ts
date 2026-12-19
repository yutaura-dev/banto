import { describe, expect, it } from "bun:test";
import { loadWorkerConfig } from "../../src/worker/config";

const REQUIRED = {
  BANTO_OWNER_SLACK_USER_ID: "U-owner",
  BANTO_SLACK_BOT_TOKEN: "bot-token",
  BANTO_SLACK_APP_TOKEN: "app-token",
  BANTO_WORKER_SLACK_CHANNEL_ID: "C-worker",
  BANTO_MAIN_SLACK_CHANNEL_ID: "C-main",
  BANTO_WORKER_REPOS_ROOT: "/home/someone/work/github.com",
  BANTO_WORKER_ALLOWED_ORGS: "some-org",
  BANTO_REVIEWER_PLUGIN_REPO: "some-owner/some-marketplace",
  HOME: "/home/someone",
};

describe("loadWorkerConfig", () => {
  it("必須の値がそろっていれば、既定値を補って設定を返す", () => {
    expect(loadWorkerConfig(REQUIRED)).toEqual({
      ownerId: "U-owner",
      slack: {
        botToken: "bot-token",
        appToken: "app-token",
        channelId: "C-worker",
        mainChannelId: "C-main",
        personas: { main: { username: "番頭", iconEmoji: ":older_man:" }, worker: { username: "手代", iconEmoji: ":boy:" } },
      },
      reposRoot: "/home/someone/work/github.com",
      allowedOrgs: new Set(["some-org"]),
      maxConcurrency: 3,
      worktreeIdleMs: 3 * 24 * 60 * 60 * 1000,
      reviewEnabled: true,
      sessionStorePath: "/home/someone/.local/state/banto/worker-sessions.json",
      worktreesRoot: "/home/someone/.local/state/banto/worktrees",
      reviewsRoot: "/home/someone/.local/state/banto/reviews",
      reviewMirrorsRoot: "/home/someone/.local/state/banto/review-mirrors",
      reviewerPlugin: { repo: { owner: "some-owner", name: "some-marketplace" }, mirrorsRoot: "/home/someone/.local/state/banto/review-mirrors/.reviewer-plugin" },
      main: {
        cwd: "/home/someone/.local/state/banto/main",
        statePath: "/home/someone/.local/state/banto/main-state.json",
      },
      readyPath: "/home/someone/.local/state/banto/ready.json",
      deployResultPath: "/home/someone/.local/state/banto/deploy-result.json",
      nixosSwitchPendingPath: "/home/someone/.local/state/banto/nixos-switch-pending.json",
      supervisor: {
        dir: "/home/someone/.local/state/banto/supervisor",
        unitsDir: "/home/someone/.config/systemd/user",
        sourceGitDir: "/home/someone/.local/state/banto/source.git",
      },
    });
  });

  it("監督役と unit の置き場所は deploy/install.sh と同じく XDG_STATE_HOME と XDG_CONFIG_HOME に従い、BANTO_STATE_DIR には従わない", () => {
    expect(loadWorkerConfig({ ...REQUIRED, XDG_STATE_HOME: "/xdg-state", XDG_CONFIG_HOME: "/xdg-config", BANTO_STATE_DIR: "/state" }).supervisor).toEqual({
      dir: "/xdg-state/banto/supervisor",
      unitsDir: "/xdg-config/systemd/user",
      sourceGitDir: "/state/source.git",
    });
  });

  it("BANTO_REVIEWER_PLUGIN_REPO があれば、レビュー役の webapp-review を取るリポジトリにする（ADR-0030）", () => {
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_REVIEWER_PLUGIN_REPO: "some-owner/some-marketplace" }).reviewerPlugin).toEqual({
      repo: { owner: "some-owner", name: "some-marketplace" },
      mirrorsRoot: "/home/someone/.local/state/banto/review-mirrors/.reviewer-plugin",
    });
  });

  it("レビューが on なのに BANTO_REVIEWER_PLUGIN_REPO が無いか空なら、起動をやめる", () => {
    const { BANTO_REVIEWER_PLUGIN_REPO, ...rest } = REQUIRED;

    expect(() => loadWorkerConfig(rest)).toThrow("BANTO_REVIEWER_PLUGIN_REPO");
    expect(() => loadWorkerConfig({ ...rest, BANTO_REVIEWER_PLUGIN_REPO: "" })).toThrow("BANTO_REVIEWER_PLUGIN_REPO");
  });

  it("レビューが off なら、BANTO_REVIEWER_PLUGIN_REPO が無くても起動する", () => {
    const { BANTO_REVIEWER_PLUGIN_REPO, ...rest } = REQUIRED;

    expect(loadWorkerConfig({ ...rest, BANTO_WORKER_REVIEW: "off" }).reviewerPlugin.repo).toBeUndefined();
  });

  it("BANTO_REVIEWER_PLUGIN_REPO が owner/name の形でなければエラーにする", () => {
    expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_REVIEWER_PLUGIN_REPO: "https://github.com/o/n" })).toThrow("BANTO_REVIEWER_PLUGIN_REPO");
  });

  it("欠けている必須の値を、すべて名前を挙げてエラーにする", () => {
    const { BANTO_SLACK_BOT_TOKEN, BANTO_WORKER_REPOS_ROOT, ...rest } = REQUIRED;

    expect(() => loadWorkerConfig(rest)).toThrow(/BANTO_SLACK_BOT_TOKEN.*BANTO_WORKER_REPOS_ROOT/);
  });

  it("手代を任せる org の許可リストを、カンマ区切りから小文字にそろえて読む", () => {
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_ALLOWED_ORGS: " Some-Org , other-org ,," }).allowedOrgs).toEqual(new Set(["some-org", "other-org"]));
  });

  it("org の許可リストが空なら、どこでも動けるとは見なさずエラーにする", () => {
    expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_ALLOWED_ORGS: " , " })).toThrow(/BANTO_WORKER_ALLOWED_ORGS/);
  });

  it("空文字の値は欠けているものとして扱う", () => {
    expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_OWNER_SLACK_USER_ID: "" })).toThrow(/BANTO_OWNER_SLACK_USER_ID/);
  });

  it("状態の置き場所は BANTO_STATE_DIR、なければ XDG_STATE_HOME を優先する", () => {
    expect(loadWorkerConfig({ ...REQUIRED, XDG_STATE_HOME: "/xdg" }).sessionStorePath).toBe("/xdg/banto/worker-sessions.json");
    expect(loadWorkerConfig({ ...REQUIRED, XDG_STATE_HOME: "/xdg", BANTO_STATE_DIR: "/state" }).sessionStorePath).toBe(
      "/state/worker-sessions.json",
    );
  });

  it("同時に動く手代の数を変えられる", () => {
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_MAX_CONCURRENCY: "5" }).maxConcurrency).toBe(5);
  });

  it("同時に動く手代の数が正の整数でなければエラーにする", () => {
    expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_MAX_CONCURRENCY: "0" })).toThrow(/BANTO_WORKER_MAX_CONCURRENCY/);
    expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_MAX_CONCURRENCY: "abc" })).toThrow(/BANTO_WORKER_MAX_CONCURRENCY/);
  });

  it("worktree を片付けるまでの、動きの無い日数を変えられる", () => {
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_WORKTREE_IDLE_DAYS: "7" }).worktreeIdleMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_WORKTREE_IDLE_DAYS: "0.5" }).worktreeIdleMs).toBe(12 * 60 * 60 * 1000);
  });

  it("worktree を片付けるまでの日数が正の数でなければエラーにする", () => {
    expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_WORKTREE_IDLE_DAYS: "0" })).toThrow(/BANTO_WORKER_WORKTREE_IDLE_DAYS/);
    expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_WORKTREE_IDLE_DAYS: "abc" })).toThrow(/BANTO_WORKER_WORKTREE_IDLE_DAYS/);
  });

  it("番頭が頼んだ手代の PR のレビューの段は既定で通り、BANTO_WORKER_REVIEW=off で止められる", () => {
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_REVIEW: "on" }).reviewEnabled).toBe(true);
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_REVIEW: "off" }).reviewEnabled).toBe(false);
  });

  it("BANTO_WORKER_REVIEW が on と off のどちらでもなければエラーにする", () => {
    expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_REVIEW: "no" })).toThrow(/BANTO_WORKER_REVIEW/);
  });

  it("claude の実行ファイルを指定できる", () => {
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_CLAUDE_EXECUTABLE: "/nix/store/x/bin/claude" }).claudeExecutable).toBe("/nix/store/x/bin/claude");
  });

  it("デプロイに使うリポジトリの URL を指定できる", () => {
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_DEPLOY_REPO: "https://example.com/some-org/some-repo.git" }).deployRepo).toBe("https://example.com/some-org/some-repo.git");
  });

  it("NixOS 設定のリポジトリの URL を指定できる", () => {
    expect(loadWorkerConfig({ ...REQUIRED, BANTO_NIXOS_REPO: "https://example.com/some-org/nixos-config.git" }).nixosRepo).toBe(
      "https://example.com/some-org/nixos-config.git",
    );
  });

  it("番頭と手代の投稿の名前とアイコンを変えられる", () => {
    const config = loadWorkerConfig({
      ...REQUIRED,
      BANTO_MAIN_SLACK_USERNAME: "ばんとう",
      BANTO_MAIN_SLACK_ICON_EMOJI: ":tea:",
      BANTO_WORKER_SLACK_USERNAME: "てだい",
      BANTO_WORKER_SLACK_ICON_EMOJI: ":hammer_and_wrench:",
    });

    expect(config.slack.personas).toEqual({
      main: { username: "ばんとう", iconEmoji: ":tea:" },
      worker: { username: "てだい", iconEmoji: ":hammer_and_wrench:" },
    });
  });

  it("アイコンの絵文字が :name: の形でなければエラーにする", () => {
    expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_WORKER_SLACK_ICON_EMOJI: "boy" })).toThrow(/BANTO_WORKER_SLACK_ICON_EMOJI/);
  });
  describe("Bash の sandbox（ADR-0021）", () => {
    it("BANTO_BASH_SANDBOX が無ければ、今までどおり sandbox を使わない", () => {
      expect(loadWorkerConfig(REQUIRED).bashSandbox).toBeUndefined();
      expect(loadWorkerConfig({ ...REQUIRED, BANTO_BASH_SANDBOX: "off" }).bashSandbox).toBeUndefined();
    });

    it("on なら有効にし、主人が足すドメインと読み込み先を番頭と手代それぞれで読む", () => {
      const config = loadWorkerConfig({
        ...REQUIRED,
        BANTO_BASH_SANDBOX: "on",
        BANTO_MAIN_BASH_SANDBOX_DOMAINS: "example.com, *.example.org",
        BANTO_WORKER_BASH_SANDBOX_DOMAINS: "pypi.org",
        BANTO_WORKER_BASH_SANDBOX_READ_PATHS: "/home/someone/.cargo,/opt/sdk",
      });

      expect(config.bashSandbox).toEqual({
        main: { extraDomains: ["example.com", "*.example.org"] },
        worker: { extraDomains: ["pypi.org"], extraReadPaths: ["/home/someone/.cargo", "/opt/sdk"] },
      });
    });

    it("足すものが無ければ空にする", () => {
      expect(loadWorkerConfig({ ...REQUIRED, BANTO_BASH_SANDBOX: "on" }).bashSandbox).toEqual({
        main: { extraDomains: [] },
        worker: { extraDomains: [], extraReadPaths: [] },
      });
    });

    it("on と off 以外の値はエラーにする", () => {
      expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_BASH_SANDBOX: "yes" })).toThrow(/BANTO_BASH_SANDBOX/);
    });

    it("読み込み先が絶対パスでなければエラーにする", () => {
      expect(() => loadWorkerConfig({ ...REQUIRED, BANTO_BASH_SANDBOX: "on", BANTO_WORKER_BASH_SANDBOX_READ_PATHS: "~/.cargo" })).toThrow(
        /BANTO_WORKER_BASH_SANDBOX_READ_PATHS/,
      );
    });
  });
});
