import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applySettings,
  checkReadPathOnDisk,
  workerReadPathsToUse,
  clearSettingsRecovery,
  settingsIgnoredOwnerMessage,
  acknowledgeSettingsEdit,
  findEditOutsideTool,
  settingsEditedOutsideNotice,
  settingsEditedOutsideOwnerMessage,
  loadSettingsAtStartup,
  settingsRecoveryNotice,
  settingsRecoveryOwnerMessage,
  isSettingKey,
  overriddenKeys,
  parseSettingsFile,
  SETTING_KEYS,
  settingsFilePath,
  settingsPolicyFor,
  updateSettingsContent,
  validateSetting,
  type SettingsPolicy,
} from "../src/settings";

const POLICY: SettingsPolicy = {
  home: "/home/someone",
  protectedDirs: ["/home/someone/.config/banto", "/home/someone/.claude", "/home/someone/.local/state/banto"],
  writableDirs: ["/home/someone/.bun", "/home/someone/work"],
};

describe("設定のファイルの置き場", () => {
  it("banto の状態ディレクトリの settings/ の下に置き、秘匿値の env ファイルの置き場とは分ける", () => {
    expect(settingsFilePath("/home/someone/.local/state/banto")).toBe("/home/someone/.local/state/banto/settings/banto.env");
  });
});

describe("読ませる場所の方針", () => {
  it("env ファイルの置き場（XDG と unit の %h の両方）、Claude Code の資格情報、banto の状態ディレクトリと unit の根を守る", () => {
    const policy = settingsPolicyFor({ home: "/home/someone", configHome: "/home/someone/.xdg", stateDir: "/srv/banto", installDir: "/home/someone/.local/state/banto", reposRoot: "/home/someone/work" });
    expect(policy.home).toBe("/home/someone");
    expect([...policy.protectedDirs].sort()).toEqual(
      [
        "/home/someone/.xdg/banto",
        "/home/someone/.config/banto",
        "/home/someone/.claude",
        "/home/someone/.claude.json",
        "/srv/banto",
        "/home/someone/.local/state/banto",
      ].sort(),
    );
  });

  it("チーフや担当の Bash が書ける場所（bun の置き場、主人の作業場所）を、書ける場所として挙げる", () => {
    const policy = settingsPolicyFor({ home: "/home/someone", configHome: "/home/someone/.config", stateDir: "/s", installDir: "/s", reposRoot: "/home/someone/work" });
    expect([...policy.writableDirs].sort()).toEqual(["/home/someone/.bun", "/home/someone/work"]);
  });
});

describe("書ける鍵", () => {
  it("秘匿値でない鍵だけを許可リストに持つ", () => {
    expect<string[]>([...SETTING_KEYS].sort()).toEqual(
      [
        "BANTO_MAIN_BASH_SANDBOX_DOMAINS",
        "BANTO_WORKER_BASH_SANDBOX_DOMAINS",
        "BANTO_WORKER_BASH_SANDBOX_READ_PATHS",
        "BANTO_WORKER_MAX_CONCURRENCY",
        "BANTO_WORKER_REVIEW",
        "BANTO_WORKER_WORKTREE_IDLE_DAYS",
      ].sort(),
    );
  });

  it("秘匿値の鍵や、信頼やコードの出どころを変える鍵は許可リストに無い", () => {
    for (const key of [
      "BANTO_SLACK_BOT_TOKEN",
      "BANTO_SLACK_APP_TOKEN",
      "BANTO_OWNER_SLACK_USER_ID",
      "BANTO_MAIN_SLACK_CHANNEL_ID",
      "BANTO_WORKER_ALLOWED_ORGS",
      "BANTO_DEPLOY_REPO",
      "BANTO_NIXOS_REPO",
      "BANTO_CLAUDE_EXECUTABLE",
      "BANTO_STATE_DIR",
      "BANTO_BASH_SANDBOX",
      "PATH",
    ]) {
      expect(isSettingKey(key)).toBe(false);
    }
  });
});

describe("値の形", () => {
  it("ドメインは、ホスト名か、2 段以上の名前に付けた *. を受け付ける", () => {
    expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_DOMAINS", "*.amazonaws.com,example.org", POLICY)).toBeUndefined();
  });

  it.each(["*", "*.com", "com", "1.2.3.4", "example.com:443", "Example.com", "a b.com", "https://example.com", "example.com,", "*.*.example.com"])(
    "ドメインの形でないもの（%p）は断る",
    (value) => {
      expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_DOMAINS", value, POLICY)).toBeString();
    },
  );

  it("読ませる場所は、ホームの下の絶対パスを受け付ける", () => {
    expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_READ_PATHS", "/home/someone/.aws,/home/someone/.config/gcloud", POLICY)).toBeUndefined();
  });

  it.each(["~/.aws", ".aws", "/home/someone/../someone/.aws", "/home/someone/.aws/", "/home/someone/a b", "/home//someone/.aws"])(
    "絶対パスの正しい形でないもの（%p）は断る",
    (value) => {
      expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_READ_PATHS", value, POLICY)).toBeString();
    },
  );

  it.each(["/", "/home", "/home/someone"])("ホームそのものや、その上（%p）は、秘匿値ごと見えるので断る", (value) => {
    expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_READ_PATHS", value, POLICY)).toBeString();
  });

  it.each(["/home/someone/.config", "/home/someone/.config/banto", "/home/someone/.config/banto/env", "/home/someone/.claude", "/home/someone/.local/state/banto/worktrees"])(
    "banto の秘匿値・資格情報・状態の置き場に重なる場所（%p）は断る",
    (value) => {
      expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_READ_PATHS", value, POLICY)).toBeString();
    },
  );

  it("並びの鍵は空の値（env の値を打ち消して、何も足さない）を受け付ける", () => {
    expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_DOMAINS", "", POLICY)).toBeUndefined();
    expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_READ_PATHS", "", POLICY)).toBeUndefined();
  });

  it.each(["/tmp/claude/docs", "/opt/data"])("ホームの外（%p）は、担当が書ける一時の場所を含みうるので断る", (value) => {
    expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_READ_PATHS", value, POLICY)).toBeString();
  });

  it.each(["/home/someone/.bun/install/cache/x", "/home/someone/work/org/repo", "/home/someone/work"])(
    "チーフや担当の Bash が書ける場所に重なる場所（%p）は、symlink に差し替えられうるので断る",
    (value) => {
      expect(validateSetting("BANTO_WORKER_BASH_SANDBOX_READ_PATHS", value, POLICY)).toBeString();
    },
  );

  it("同時に動く担当の数は 1 から 10 の整数", () => {
    expect(validateSetting("BANTO_WORKER_MAX_CONCURRENCY", "4", POLICY)).toBeUndefined();
    for (const value of ["0", "11", "2.5", "-1", "04", " 4", "x"]) expect(validateSetting("BANTO_WORKER_MAX_CONCURRENCY", value, POLICY)).toBeString();
  });

  it("worktree を片付けるまでの日数は 365 日までの正の数", () => {
    expect(validateSetting("BANTO_WORKER_WORKTREE_IDLE_DAYS", "0.5", POLICY)).toBeUndefined();
    for (const value of ["0", "366", "1e3", "-1", "", "abc"]) expect(validateSetting("BANTO_WORKER_WORKTREE_IDLE_DAYS", value, POLICY)).toBeString();
  });

  it("レビューの切り替えは on か off", () => {
    expect(validateSetting("BANTO_WORKER_REVIEW", "off", POLICY)).toBeUndefined();
    expect(validateSetting("BANTO_WORKER_REVIEW", "no", POLICY)).toBeString();
  });

  it("許可リストに無い鍵は、値に関わらず断る", () => {
    expect(validateSetting("BANTO_SLACK_BOT_TOKEN", "xoxb-1", POLICY)).toBeString();
  });

  it.each([
    ["BANTO_WORKER_BASH_SANDBOX_DOMAINS", "example.org,xoxb-secret-1"],
    ["BANTO_MAIN_BASH_SANDBOX_DOMAINS", "xoxb-secret-1"],
    ["BANTO_WORKER_BASH_SANDBOX_READ_PATHS", "/home/someone/.aws,xoxb-secret-1"],
    ["BANTO_WORKER_BASH_SANDBOX_READ_PATHS", "/home/someone/xoxb-secret-1/../x"],
    ["BANTO_WORKER_BASH_SANDBOX_READ_PATHS", "/opt/xoxb-secret-1"],
    ["BANTO_WORKER_BASH_SANDBOX_READ_PATHS", "/home/someone/.config/banto/xoxb-secret-1"],
    ["BANTO_WORKER_BASH_SANDBOX_READ_PATHS", "/home/someone/.bun/xoxb-secret-1"],
  ])("%s の断る理由には、要素の値を写さず、何番目かだけを書く", (key, value) => {
    const error = validateSetting(key, value, POLICY) ?? "";
    expect(error).not.toContain("xoxb-secret-1");
    expect(error).toMatch(/番目/);
  });

  it("起動のときの読み込みの理由にも、並びの要素の値を写さない", () => {
    expect(() => parseSettingsFile("BANTO_WORKER_BASH_SANDBOX_DOMAINS=xoxb-secret-1\n", POLICY)).toThrow(/1 行目/);
    expect(() => parseSettingsFile("BANTO_WORKER_BASH_SANDBOX_DOMAINS=xoxb-secret-1\n", POLICY)).not.toThrow(/xoxb-secret-1/);
  });

  it("改行を含む値は、ほかの鍵を書き足せるので断る", () => {
    expect(validateSetting("BANTO_WORKER_REVIEW", "on\nBANTO_DEPLOY_REPO=x", POLICY)).toBeString();
  });
});

describe("設定のファイルを読む", () => {
  it("KEY=value の行を読み、空行と # の行を飛ばす", () => {
    const settings = parseSettingsFile("# メモ\n\nBANTO_WORKER_MAX_CONCURRENCY=4\nBANTO_WORKER_REVIEW=off\n", POLICY);
    expect(Object.fromEntries(settings)).toEqual({ BANTO_WORKER_MAX_CONCURRENCY: "4", BANTO_WORKER_REVIEW: "off" });
  });

  it("秘匿値の鍵が書かれていたら、値を見せずに行番号と鍵の名前で断る", () => {
    expect(() => parseSettingsFile("BANTO_WORKER_REVIEW=on\nBANTO_SLACK_BOT_TOKEN=xoxb-secret\n", POLICY)).toThrow(/2 行目.*BANTO_SLACK_BOT_TOKEN/);
    expect(() => parseSettingsFile("BANTO_SLACK_BOT_TOKEN=xoxb-secret\n", POLICY)).not.toThrow(/xoxb-secret/);
  });

  it("KEY=value の形でない行は断る", () => {
    expect(() => parseSettingsFile("export BANTO_WORKER_REVIEW=on\n", POLICY)).toThrow(/1 行目/);
  });

  it("同じ鍵が 2 度あれば、どちらが効くか分からないので断る", () => {
    expect(() => parseSettingsFile("BANTO_WORKER_REVIEW=on\nBANTO_WORKER_REVIEW=off\n", POLICY)).toThrow(/2 行目/);
  });

  it("値の形が違えば断る", () => {
    expect(() => parseSettingsFile("BANTO_WORKER_BASH_SANDBOX_READ_PATHS=/home/someone\n", POLICY)).toThrow(/1 行目/);
  });
});

describe("env と設定のファイルの合成", () => {
  it("両方にある鍵は、設定のファイルの値が勝つ", () => {
    const env = { BANTO_WORKER_MAX_CONCURRENCY: "3", BANTO_SLACK_BOT_TOKEN: "xoxb" };
    const merged = applySettings(env, new Map([["BANTO_WORKER_MAX_CONCURRENCY", "5"]]));
    expect(merged.BANTO_WORKER_MAX_CONCURRENCY).toBe("5");
    expect(merged.BANTO_SLACK_BOT_TOKEN).toBe("xoxb");
  });

  it("設定のファイルに無い鍵は、env の値がそのまま効く", () => {
    const merged = applySettings({ BANTO_WORKER_BASH_SANDBOX_DOMAINS: "example.org" }, new Map());
    expect(merged.BANTO_WORKER_BASH_SANDBOX_DOMAINS).toBe("example.org");
  });

  it("env の元の値は書き換えない", () => {
    const env = { BANTO_WORKER_REVIEW: "on" };
    applySettings(env, new Map([["BANTO_WORKER_REVIEW", "off"]]));
    expect(env.BANTO_WORKER_REVIEW).toBe("on");
  });

  it("env と違う値で上書きした鍵を挙げる", () => {
    const env = { BANTO_WORKER_REVIEW: "on", BANTO_WORKER_MAX_CONCURRENCY: "3" };
    const settings = new Map([
      ["BANTO_WORKER_REVIEW", "off"],
      ["BANTO_WORKER_MAX_CONCURRENCY", "3"],
      ["BANTO_WORKER_WORKTREE_IDLE_DAYS", "2"],
    ] as const);
    expect(overriddenKeys(env, settings)).toEqual(["BANTO_WORKER_REVIEW"]);
  });
});

describe("設定のファイルを書き換える中身", () => {
  it("ある鍵はその行を置き換え、ほかの行とコメントは残す", () => {
    const before = "# メモ\nBANTO_WORKER_REVIEW=on\nBANTO_WORKER_MAX_CONCURRENCY=3\n";
    expect(updateSettingsContent(before, new Map([["BANTO_WORKER_REVIEW", "off"]]))).toBe("# メモ\nBANTO_WORKER_REVIEW=off\nBANTO_WORKER_MAX_CONCURRENCY=3\n");
  });

  it("無い鍵は末尾に足す。改行で終わらないファイルにも行として足す", () => {
    expect(updateSettingsContent("", new Map([["BANTO_WORKER_REVIEW", "off"]]))).toBe("BANTO_WORKER_REVIEW=off\n");
    expect(updateSettingsContent("# メモ", new Map([["BANTO_WORKER_REVIEW", "off"]]))).toBe("# メモ\nBANTO_WORKER_REVIEW=off\n");
  });

  it("undefined の鍵は行を消す", () => {
    expect(updateSettingsContent("BANTO_WORKER_REVIEW=on\nBANTO_WORKER_MAX_CONCURRENCY=3\n", new Map([["BANTO_WORKER_REVIEW", undefined]]))).toBe("BANTO_WORKER_MAX_CONCURRENCY=3\n");
  });
});

describe("読ませる場所を、ディスクの上で確かめる", () => {
  let root: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "banto-readpath-")));
    await mkdir(join(root, "real", "docs"), { recursive: true });
    await mkdir(join(root, "secret"), { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("途中に symlink の無い、ある場所を受け付ける", async () => {
    expect(await checkReadPathOnDisk(join(root, "real", "docs"))).toBeUndefined();
  });

  it("symlink そのものは、行き先が見えないので断る。理由にパスは写さない", async () => {
    await symlink(join(root, "secret"), join(root, "link"));
    const error = await checkReadPathOnDisk(join(root, "link"));
    expect(error).toBeString();
    expect(error).not.toContain(root);
  });

  it("途中の段が symlink なら断る", async () => {
    await symlink(join(root, "real"), join(root, "via"));
    expect(await checkReadPathOnDisk(join(root, "via", "docs"))).toBeString();
  });

  it("無い場所は、あとから symlink を置かれうるので断る", async () => {
    expect(await checkReadPathOnDisk(join(root, "missing"))).toBeString();
  });
});

describe("起動のときに設定のファイルを読む", () => {
  let root: string;
  let path: string;
  const accept = () => {};
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "banto-startup-"));
    path = join(root, "settings", "banto.env");
    await mkdir(join(root, "settings"), { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("チーフの Bash の sandbox が off なら、設定のファイルを読まず、触らず、読まなかったことを返す", async () => {
    await writeFile(path, "BANTO_WORKER_REVIEW=off\n");
    await writeFile(`${path}.recovery.json`, JSON.stringify({ kind: "set-aside", rejectedPath: `${path}.rejected`, reason: "x" }));

    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept, enabled: false });

    expect(loaded.settings.size).toBe(0);
    expect(loaded.recovery).toBeUndefined();
    expect(loaded.ignored).toBe(true);
    expect(await readFile(path, "utf8")).toBe("BANTO_WORKER_REVIEW=off\n");
  });

  it("sandbox が off でも、設定のファイルが無ければ、読まなかったことを知らせない", async () => {
    await rm(join(root, "settings"), { recursive: true });
    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept, enabled: false });
    expect(loaded.ignored).toBeUndefined();
  });

  it("sandbox が off で設定のファイルを読まなかったときの主人への文には、理由と戻し方を書く", () => {
    const text = settingsIgnoredOwnerMessage(path);
    expect(text).toContain(path);
    expect(text).toContain("BANTO_BASH_SANDBOX");
    expect(text).toContain("env ファイル");
  });

  it("設定のファイルを読めない（ディレクトリになっているなど）ときも起動を止めず、env だけで動いていると知らせる", async () => {
    await mkdir(path, { recursive: true });

    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });

    expect(loaded.settings.size).toBe(0);
    expect(loaded.recovery?.kind).toBe("set-aside");
    expect(loaded.recovery?.reason).toContain("設定のファイルを扱えませんでした");
  });

  it("ファイルが無ければ、空の設定で知らせも無い", async () => {
    await rm(join(root, "settings"), { recursive: true });
    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });
    expect(loaded.settings.size).toBe(0);
    expect(loaded.recovery).toBeUndefined();
  });

  it("正しいファイルは、そのまま読む", async () => {
    await writeFile(path, "BANTO_WORKER_REVIEW=off\n");
    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });
    expect(loaded.settings.get("BANTO_WORKER_REVIEW")).toBe("off");
    expect(loaded.recovery).toBeUndefined();
  });

  it("壊れていて前の中身があれば、壊れたものを退避し、前の中身に戻して起動を続ける", async () => {
    await writeFile(path, "BANTO_UNKNOWN=1\n");
    await writeFile(`${path}.prev`, "BANTO_WORKER_REVIEW=off\n");

    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });

    expect(loaded.settings.get("BANTO_WORKER_REVIEW")).toBe("off");
    expect(loaded.recovery?.kind).toBe("restored-previous");
    expect(await readFile(path, "utf8")).toBe("BANTO_WORKER_REVIEW=off\n");
    expect(await readFile(`${path}.rejected`, "utf8")).toBe("BANTO_UNKNOWN=1\n");
  });

  it("前の中身に戻したときは、退避したファイルと値が違う鍵を、値を入れずに知らせる", async () => {
    await writeFile(path, "BANTO_WORKER_REVIEW=broken\nBANTO_WORKER_BASH_SANDBOX_DOMAINS=a.example.com\nBANTO_WORKER_MAX_CONCURRENCY=3\n");
    await writeFile(`${path}.prev`, "BANTO_WORKER_REVIEW=off\nBANTO_WORKER_BASH_SANDBOX_DOMAINS=a.example.com,b.example.com\nBANTO_WORKER_MAX_CONCURRENCY=3\n");

    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });

    expect(loaded.recovery?.kind).toBe("restored-previous");
    expect(loaded.recovery?.revertedKeys).toEqual(["BANTO_WORKER_BASH_SANDBOX_DOMAINS", "BANTO_WORKER_REVIEW"]);
    const message = settingsRecoveryOwnerMessage(loaded.recovery!);
    expect(message).toContain("BANTO_WORKER_BASH_SANDBOX_DOMAINS");
    expect(message).toContain("広がっている");
    expect(message).not.toContain("b.example.com");
    const notice = settingsRecoveryNotice(loaded.recovery!);
    expect(notice).toContain('reverted="BANTO_WORKER_BASH_SANDBOX_DOMAINS,BANTO_WORKER_REVIEW"');
    expect(notice).toContain('widened="BANTO_WORKER_BASH_SANDBOX_DOMAINS"');
    expect(notice).not.toContain("b.example.com");
  });

  it("前の中身に戻した鍵の知らせは、次に立ち上がったときも残る", async () => {
    await writeFile(path, "BANTO_WORKER_REVIEW=broken\n");
    await writeFile(`${path}.prev`, "BANTO_WORKER_REVIEW=off\nBANTO_WORKER_BASH_SANDBOX_READ_PATHS=/home/someone/docs\n");
    await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });

    const again = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });

    expect(again.recovery?.revertedKeys).toEqual(["BANTO_WORKER_BASH_SANDBOX_READ_PATHS", "BANTO_WORKER_REVIEW"]);
  });

  it("壊れていて前の中身も使えなければ、退避して env だけで起動を続ける", async () => {
    await writeFile(path, "壊れた行\n");
    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });
    expect(loaded.settings.size).toBe(0);
    expect(loaded.recovery?.kind).toBe("set-aside");
    expect(await readFile(path, "utf8").catch(() => undefined)).toBeUndefined();
  });

  it("形は正しくても banto が立ち上がれない設定なら、同じく退避する", async () => {
    await writeFile(path, "BANTO_WORKER_REVIEW=off\n");
    const loaded = await loadSettingsAtStartup({
      path,
      policy: POLICY,
      validateBaseline: accept,
      validate: (env) => {
        if (env.BANTO_WORKER_REVIEW === "off") throw new Error("立ち上がれません");
      },
    });
    expect(loaded.recovery?.kind).toBe("set-aside");
    expect(loaded.recovery?.reason).toContain("立ち上がれません");
  });

  it("env ファイルだけで立ち上がれないときは、設定のファイルに触らずに起動を止める", async () => {
    await writeFile(path, "BANTO_WORKER_REVIEW=off\n");
    const failing = loadSettingsAtStartup({
      path,
      policy: POLICY,
      validateBaseline: () => {
        throw new Error("missing required env: BANTO_SLACK_BOT_TOKEN");
      },
      validate: accept,
    });
    await expect(failing).rejects.toThrow("missing required env");
    expect(await readFile(path, "utf8")).toBe("BANTO_WORKER_REVIEW=off\n");
  });

  it("退避したことは、知らせを消すまで、次に立ち上がったときも返す", async () => {
    await writeFile(path, "壊れた行\n");
    await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });

    const again = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });
    expect(again.recovery?.kind).toBe("set-aside");

    await clearSettingsRecovery(path);
    const cleared = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });
    expect(cleared.recovery).toBeUndefined();
  });

  it("前の中身に戻す途中で止まっていたら、次に立ち上がったときに戻し直す", async () => {
    await writeFile(`${path}.prev`, "BANTO_WORKER_REVIEW=off\n");
    await writeFile(`${path}.recovery.json`, JSON.stringify({ kind: "restored-previous", rejectedPath: `${path}.rejected`, reason: "x" }));

    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });

    expect(loaded.settings.get("BANTO_WORKER_REVIEW")).toBe("off");
    expect(await readFile(path, "utf8")).toBe("BANTO_WORKER_REVIEW=off\n");
  });

  it("戻す途中で止まっていて、前の中身も今は使えなければ、env だけで動いていると知らせる", async () => {
    await writeFile(`${path}.prev`, "壊れた行\n");
    await writeFile(`${path}.recovery.json`, JSON.stringify({ kind: "restored-previous", rejectedPath: `${path}.rejected`, reason: "x" }));
    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });
    expect(loaded.settings.size).toBe(0);
    expect(loaded.recovery?.kind).toBe("set-aside");
  });

  it("主人に #main で直接見せる文には、何が起きたか・退避先・理由を書き、値は入れない", async () => {
    await writeFile(path, "BANTO_SLACK_BOT_TOKEN=xoxb-secret\n");
    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });
    const text = settingsRecoveryOwnerMessage(loaded.recovery!);
    expect(text).toContain(`${path}.rejected`);
    expect(text).toContain("BANTO_SLACK_BOT_TOKEN");
    expect(text).toContain("env ファイルと既定の値だけ");
    expect(text).not.toContain("xoxb-secret");
  });

  it("知らせには値を入れない", async () => {
    await writeFile(path, "BANTO_SLACK_BOT_TOKEN=xoxb-secret\n");
    const loaded = await loadSettingsAtStartup({ path, policy: POLICY, validateBaseline: accept, validate: accept });
    expect(settingsRecoveryNotice(loaded.recovery!)).not.toContain("xoxb-secret");
    expect(settingsRecoveryNotice(loaded.recovery!)).toContain("<settings-recovered");
  });
});

describe("担当に読ませる場所を、出どころで分けて確かめる", () => {
  const symlinked = async (path: string) => (path === "/home/someone/link" ? "途中の段に symlink があります" : undefined);

  it("設定のファイルの場所は、ディスクの上で確かめ、合わないものは外して知らせる", async () => {
    const skipped: string[] = [];
    const paths = await workerReadPathsToUse(["/home/someone/.aws", "/home/someone/link"], {
      fromSettingsFile: true,
      check: symlinked,
      onSkip: (path) => skipped.push(path),
    });
    expect(paths).toEqual(["/home/someone/.aws"]);
    expect(skipped).toEqual(["/home/someone/link"]);
  });

  it("env ファイルの場所は、今までどおりそのまま読ませ、移行で黙って読めなくしない", async () => {
    const skipped: string[] = [];
    const paths = await workerReadPathsToUse(["/home/someone/.aws", "/home/someone/link"], {
      fromSettingsFile: false,
      check: symlinked,
      onSkip: (path) => skipped.push(path),
    });
    expect(paths).toEqual(["/home/someone/.aws", "/home/someone/link"]);
    expect(skipped).toEqual([]);
  });
});

describe("道具の外で書き換えられた設定のファイルを、起動のときに見つける", () => {
  let root: string;
  let path: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "banto-edited-"));
    path = join(root, "banto.env");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("設定のファイルが無ければ、何も見つけない", async () => {
    expect(await findEditOutsideTool(path)).toBeUndefined();
  });

  it("承認して書いた中身と同じなら、何も見つけない", async () => {
    await writeFile(path, "BANTO_WORKER_REVIEW=off\n");
    await writeFile(`${path}.approved`, "BANTO_WORKER_REVIEW=off\n");
    expect(await findEditOutsideTool(path)).toBeUndefined();
  });

  it("承認して書いた中身と違えば、値の違う鍵を返す", async () => {
    await writeFile(path, "BANTO_WORKER_REVIEW=off\nBANTO_WORKER_BASH_SANDBOX_DOMAINS=a.example.com,evil.example.com\n");
    await writeFile(`${path}.approved`, "BANTO_WORKER_REVIEW=off\nBANTO_WORKER_BASH_SANDBOX_DOMAINS=a.example.com\n");
    expect(await findEditOutsideTool(path)).toEqual(["BANTO_WORKER_BASH_SANDBOX_DOMAINS"]);
  });

  it("承認の記録が無いのに設定のファイルがあれば、書いてある鍵を返す", async () => {
    await writeFile(path, "BANTO_WORKER_MAX_CONCURRENCY=4\n");
    expect(await findEditOutsideTool(path)).toEqual(["BANTO_WORKER_MAX_CONCURRENCY"]);
  });

  it("鍵の値は同じでも中身が違えば、鍵は空で見つけたことを返す", async () => {
    await writeFile(path, "# 主人のメモ\nBANTO_WORKER_REVIEW=off\n");
    await writeFile(`${path}.approved`, "BANTO_WORKER_REVIEW=off\n");
    expect(await findEditOutsideTool(path)).toEqual([]);
  });

  it("主人に知らせたあとは、今の中身を承認の記録にして、同じ書き換えを二度知らせない", async () => {
    await writeFile(path, "BANTO_WORKER_MAX_CONCURRENCY=4\n");
    await acknowledgeSettingsEdit(path);
    expect(await findEditOutsideTool(path)).toBeUndefined();
  });

  it("知らせには鍵の名前を入れ、読ませる場所・つなげる先が広がりうることを書き、値は入れない", () => {
    const keys = ["BANTO_WORKER_BASH_SANDBOX_DOMAINS", "BANTO_WORKER_REVIEW"] as const;
    const message = settingsEditedOutsideOwnerMessage([...keys]);
    expect(message).toContain("change_settings の外");
    expect(message).toContain("BANTO_WORKER_BASH_SANDBOX_DOMAINS");
    expect(message).toContain("広がっている");
    const notice = settingsEditedOutsideNotice([...keys]);
    expect(notice).toBe('<settings-edited-outside keys="BANTO_WORKER_BASH_SANDBOX_DOMAINS,BANTO_WORKER_REVIEW" widened="BANTO_WORKER_BASH_SANDBOX_DOMAINS" />');
  });
});
