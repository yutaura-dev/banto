import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import { escapeAttribute } from "./main/prompt";

/**
 * banto の秘匿値でない設定（ADR-0033）。
 * 秘匿値（Slack のトークンなど）は、これまでどおり unit が読む env ファイル（~/.config/banto/env）に置き、チーフにも担当にも読ませない。
 * 秘匿値でない設定は、状態ディレクトリの settings/banto.env に置く。チーフは読めるが、直接は書けない。
 * 書く道は、主人のカードで承認を得る change_settings の道具（src/main/settings-tool.ts）だけにする。
 */

/**
 * 設定のファイルに書ける鍵。
 * ここに入れない鍵とその理由: トークンと Slack の ID は秘匿値か公開できない値。BANTO_WORKER_ALLOWED_ORGS は担当が信頼の確認なしに読む
 * .claude/ の出どころを決める。BANTO_DEPLOY_REPO・BANTO_NIXOS_REPO・BANTO_CLAUDE_EXECUTABLE は動かすコードの出どころを決める。
 * BANTO_STATE_DIR と BANTO_WORKER_REPOS_ROOT は守っている置き場所そのものを動かす。BANTO_BASH_SANDBOX は sandbox を丸ごと外せる。
 * どれも、承認のカード 1 枚で変えるには影響が大きすぎるので、主人が env ファイルを手で書く
 */
export const SETTING_KEYS = [
  "BANTO_WORKER_MAX_CONCURRENCY",
  "BANTO_WORKER_WORKTREE_IDLE_DAYS",
  "BANTO_WORKER_REVIEW",
  "BANTO_MAIN_BASH_SANDBOX_DOMAINS",
  "BANTO_WORKER_BASH_SANDBOX_DOMAINS",
  "BANTO_WORKER_BASH_SANDBOX_READ_PATHS",
] as const;

export type SettingKey = (typeof SETTING_KEYS)[number];

/** カンマ区切りの並びの鍵。道具で 1 つずつ足し引きできる */
export const LIST_SETTING_KEYS: ReadonlySet<SettingKey> = new Set(["BANTO_MAIN_BASH_SANDBOX_DOMAINS", "BANTO_WORKER_BASH_SANDBOX_DOMAINS", "BANTO_WORKER_BASH_SANDBOX_READ_PATHS"]);

/**
 * 読ませる場所の方針。home はホーム（そのものとその上は、ホームの秘匿値ごと見えるので断る）。
 * protectedDirs は、中も上も断る場所（banto の env ファイルの置き場、Claude Code の資格情報、banto の状態ディレクトリ）。
 * writableDirs は、チーフや担当の Bash が書ける場所。中も上も断る（読ませたあとに、その中を symlink に差し替えられうるため）
 */
export type SettingsPolicy = { home: string; protectedDirs: readonly string[]; writableDirs: readonly string[] };

export type Settings = ReadonlyMap<SettingKey, string>;

type Env = Record<string, string | undefined>;

const MAX_CONCURRENCY_LIMIT = 10;
const MAX_IDLE_DAYS = 365;
// 先頭の *. を除いて 2 段以上。最後の段は英字で始め、IP アドレスを断る
const DOMAIN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
// 空白・カンマ・引用符などを含まない絶対パス。sandbox の設定へそのまま渡すので、解釈の揺れる文字を入れない
const ABSOLUTE_PATH = /^\/[A-Za-z0-9._@+\-/]+$/;
const LINE = /^([A-Z][A-Z0-9_]*)=(.*)$/;

export function settingsFilePath(stateDir: string): string {
  return join(stateDir, "settings", "banto.env");
}

export function isSettingKey(key: string): key is SettingKey {
  return (SETTING_KEYS as readonly string[]).includes(key);
}

/** 値が鍵に合えば undefined、合わなければ理由を返す。理由に値は入れない（誤って秘匿値が渡ったときにログへ出さないため） */
export function validateSetting(key: string, value: string, policy: SettingsPolicy): string | undefined {
  if (!isSettingKey(key)) return `${key} は設定の道具で書ける鍵ではありません。書けるのは ${SETTING_KEYS.join(", ")} です`;
  if (/[\u0000-\u001f\u007f]/.test(value)) return `${key} の値に改行や制御文字は書けません`;
  switch (key) {
    case "BANTO_WORKER_MAX_CONCURRENCY":
      return /^[1-9][0-9]*$/.test(value) && Number(value) <= MAX_CONCURRENCY_LIMIT ? undefined : `${key} は 1 から ${MAX_CONCURRENCY_LIMIT} の整数です`;
    case "BANTO_WORKER_WORKTREE_IDLE_DAYS":
      return /^[0-9]+(\.[0-9]+)?$/.test(value) && Number(value) > 0 && Number(value) <= MAX_IDLE_DAYS ? undefined : `${key} は ${MAX_IDLE_DAYS} までの正の数です`;
    case "BANTO_WORKER_REVIEW":
      return value === "on" || value === "off" ? undefined : `${key} は on か off です`;
    case "BANTO_MAIN_BASH_SANDBOX_DOMAINS":
    case "BANTO_WORKER_BASH_SANDBOX_DOMAINS":
      return validateList(key, value, (item) =>
        DOMAIN.test(item) ? undefined : `ドメインの形ではありません（小文字のホスト名か、2 段以上の名前に付けた *.。ポートや IP アドレスは書けません）`,
      );
    case "BANTO_WORKER_BASH_SANDBOX_READ_PATHS":
      return validateList(key, value, (item) => validateReadPath(item, policy));
  }
}

function validateList(key: string, value: string, validateItem: (item: string) => string | undefined): string | undefined {
  // 空の値を受け付ける理由: env ファイルにある並びを、設定のファイルの側で打ち消せるようにするため（設定のファイルが勝つ）
  if (value === "") return undefined;
  const items = value.split(",");
  // 空の要素を断る理由: 末尾のカンマなどの書き損じを、黙って読み飛ばさないため
  if (items.some((item) => item === "")) return `${key} は空でない要素のカンマ区切りです（空白も入れません）`;
  // 何番目かだけを書き、要素の値を写さない理由: 誤って秘匿値を並びに書いたとき、理由が起動の退避の知らせ（ログ・#main・チーフ）に流れるため
  for (const [index, item] of items.entries()) {
    const error = validateItem(item);
    if (error !== undefined) return `${key} の ${index + 1} 番目の要素: ${error}`;
  }
  return undefined;
}

function validateReadPath(path: string, policy: SettingsPolicy): string | undefined {
  // normalize と比べる理由: .. や // や末尾の / があると、方針で比べる場所と sandbox が開く場所がずれうるため
  if (!ABSOLUTE_PATH.test(path) || posix.normalize(path) !== path || path.endsWith("/")) return "正規化した絶対パスではありません";
  if (isSameOrInside(policy.home, path)) return "ホームそのものかその上で、秘匿値ごと読めてしまいます";
  // ホームの外を断る理由: /tmp のように担当自身が書ける場所を含み、読ませたあとに symlink へ差し替えられうるため
  if (!isSameOrInside(path, policy.home)) return "ホームの下ではありません";
  for (const dir of policy.protectedDirs) {
    if (isSameOrInside(path, dir) || isSameOrInside(dir, path)) return `banto の秘匿値・資格情報・状態の置き場（${dir}）に重なります`;
  }
  for (const dir of policy.writableDirs) {
    if (isSameOrInside(path, dir) || isSameOrInside(dir, path)) return `チーフや担当が書ける場所（${dir}）に重なり、symlink に差し替えられえます`;
  }
  return undefined;
}

/** inner が outer と同じか、その下にあるか */
function isSameOrInside(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer === "/" ? "/" : `${outer}/`);
}

/**
 * 設定のファイルを読む。KEY=value の行と、空行・# の行だけを受け付ける。
 * 許可リストに無い鍵や、形の違う値があれば、起動を止める。黙って飛ばすと、主人が書いた設定が効かないまま気づけないため。
 * 理由には値を入れない: 誤って秘匿値をここに書いたとき、ログに出さないため
 */
export function parseSettingsFile(content: string, policy: SettingsPolicy): Settings {
  const settings = new Map<SettingKey, string>();
  content.split("\n").forEach((raw, index) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const where = `設定のファイルの ${index + 1} 行目`;
    if (line.trim() === "" || line.trimStart().startsWith("#")) return;
    const match = LINE.exec(line);
    if (match === null) throw new Error(`${where} が KEY=value の形ではありません`);
    const [, key = "", value = ""] = match;
    if (!isSettingKey(key)) throw new Error(`${where}: ${key} は設定のファイルに書けない鍵です。秘匿値やそのほかの鍵は env ファイルに書いてください（ADR-0033）`);
    if (settings.has(key)) throw new Error(`${where}: ${key} が 2 度書かれています`);
    const error = validateSetting(key, value, policy);
    if (error !== undefined) throw new Error(`${where}: ${error}`);
    settings.set(key, value);
  });
  return settings;
}

/** env に設定を重ねる。両方にある鍵は設定のファイルが勝つ（ADR-0033）。env は書き換えない */
export function applySettings(env: Env, settings: Settings): Env {
  return { ...env, ...Object.fromEntries(settings) };
}

/** 設定のファイルが、env と違う値で上書きしている鍵 */
export function overriddenKeys(env: Env, settings: Settings): SettingKey[] {
  return [...settings].filter(([key, value]) => env[key] !== undefined && env[key] !== "" && env[key] !== value).map(([key]) => key);
}

/**
 * 設定のファイルの中身を書き換えた結果を返す。値が undefined の鍵は行を消し、ある鍵はその行を置き換え、無い鍵は末尾に足す。
 * ほかの行（コメントなど）はそのまま残す。主人が手で書いたメモを、道具が消さないため
 */
export function updateSettingsContent(content: string, changes: ReadonlyMap<SettingKey, string | undefined>): string {
  const lines = content === "" ? [] : content.replace(/\n$/, "").split("\n");
  const pending = new Map(changes);
  const kept: string[] = [];
  for (const line of lines) {
    const key = LINE.exec(line)?.[1];
    if (key !== undefined && isSettingKey(key) && pending.has(key)) {
      const value = pending.get(key);
      pending.delete(key);
      if (value !== undefined) kept.push(`${key}=${value}`);
      continue;
    }
    kept.push(line);
  }
  for (const [key, value] of pending) if (value !== undefined) kept.push(`${key}=${value}`);
  return kept.length === 0 ? "" : `${kept.join("\n")}\n`;
}

export type SettingsPolicyLocations = {
  home: string;
  /** XDG_CONFIG_HOME（無ければ ~/.config） */
  configHome: string;
  /** banto の状態ディレクトリ（BANTO_STATE_DIR に従う） */
  stateDir: string;
  /** unit が監督役・bun・リリースを起こす根（XDG_STATE_HOME/banto） */
  installDir: string;
  /** 主人の作業場所（BANTO_WORKER_REPOS_ROOT）。担当はもう読めて、checkout の .git に書ける */
  reposRoot: string;
};

/**
 * 担当の Bash に読ませてはいけない場所。
 * env ファイルは XDG と unit の %h の両方を挙げる理由: unit は %h/.config/banto から読むので、XDG_CONFIG_HOME を変えるとずれるため。
 * 状態ディレクトリを挙げる理由: チーフの状態や、ほかの担当の worktree とレビューの材料があるため
 */
export function settingsPolicyFor({ home, configHome, stateDir, installDir, reposRoot }: SettingsPolicyLocations): SettingsPolicy {
  return {
    home,
    protectedDirs: [...new Set([join(configHome, "banto"), join(home, ".config", "banto"), join(home, ".claude"), join(home, ".claude.json"), stateDir, installDir])],
    // 画像と人格の置き場・担当の worktree は stateDir の下で、protectedDirs が断る。一時の場所はホームの外で、validateReadPath が断る
    writableDirs: [...new Set([join(home, ".bun"), reposRoot])],
  };
}

/**
 * 読ませる場所が、ディスクの上で、途中も含めて symlink でない実在の場所かを確かめる。合えば undefined、合わなければ理由を返す。
 * 文字列だけで確かめない理由: 守っている場所の外の名前に、守っている場所への symlink を置かれると、sandbox がそれをたどって
 * 秘匿値の置き場を読ませうるため。無い場所を断る理由: 承認のあとに、その名前で symlink を置かれうるため。
 * 道具で尋ねる前と、sandbox を組み立てるたびの両方で確かめる（承認のあとに差し替えられても効かせないため）
 */
export async function checkReadPathOnDisk(path: string): Promise<string | undefined> {
  let current = "/";
  for (const part of path.split("/").filter((segment) => segment !== "")) {
    current = posix.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return "途中の段に symlink があります。行き先の実際の場所を書いてください";
    } catch {
      return "ありません（無い場所は、あとから symlink を置かれうるので書けません）";
    }
  }
  return undefined;
}

export type SettingsRecovery = {
  /** restored-previous: 前に書いた中身に戻した。set-aside: 退避して、env だけで動かした */
  kind: "restored-previous" | "set-aside";
  /** 退避した壊れたファイル */
  rejectedPath: string;
  reason: string;
  /** restored-previous のとき、退避したファイルと前の中身で値が違う鍵。値は持たない */
  revertedKeys?: SettingKey[];
};

export type LoadedSettings = {
  settings: Settings;
  recovery?: SettingsRecovery;
  /** enabled が false で、設定のファイルがあったのに読まなかった */
  ignored?: true;
};

type StartupValidate = (env: Record<string, string>) => void;

/**
 * 起動のときに設定のファイルを読む。読めない・形が違う・banto が立ち上がれない設定なら、<path>.rejected に退避し、
 * change_settings が残した前の中身（<path>.prev）が使えればそれに戻し、使えなければ env だけで起動を続ける。
 * 起動を止めない理由: systemd が 5 秒おきに立ち上げ直し続け、知らせる経路の banto 自身が動かないので、主人が気づけないため。
 * 戻したことは、チーフに <settings-recovered> で知らせ、チーフが主人に伝える（黙って効かなくしない）。
 * 知らせは <path>.recovery.json に残し、clearSettingsRecovery で消すまで、立ち上がるたびに返す。退避のあと起動の途中で落ちても、知らせを失わないため。
 *
 * validateBaseline（env だけで立ち上がれるか）を先に確かめる理由: env の不備を設定のファイルのせいにして、承認済みの設定を退避しないため。
 * env だけで立ち上がれないときは、設定のファイルに触らずに投げる（これまでどおり起動を止める）
 */
export async function loadSettingsAtStartup({
  path,
  policy,
  validateBaseline,
  validate,
  enabled = true,
}: {
  path: string;
  policy: SettingsPolicy;
  validateBaseline: () => void;
  validate: StartupValidate;
  /**
   * false なら設定のファイルを読まず、触らない（チーフの Bash の sandbox が off のとき）。
   * sandbox が off だと、チーフの Bash は設定のファイルも承認の記録も前の中身も書けるので、主人の承認を通らない変更を効かなくするには読まないしかないため
   */
  enabled?: boolean;
}): Promise<LoadedSettings> {
  validateBaseline();
  // ファイルの読み書きの失敗（権限、ディレクトリになっている、ディスクがいっぱい など）でも投げない理由:
  // 投げると起動が止まり、systemd が立ち上げ直し続けて、知らせる経路の banto 自身が動かないため
  try {
    return await loadSettingsFromDisk(path, policy, validate, enabled);
  } catch (error) {
    if (!enabled) return { settings: new Map(), ignored: true };
    const reason = `設定のファイルを扱えませんでした: ${error instanceof Error ? error.message : String(error)}`;
    return { settings: new Map(), recovery: { kind: "set-aside", rejectedPath: "", reason } };
  }
}

async function loadSettingsFromDisk(path: string, policy: SettingsPolicy, validate: StartupValidate, enabled: boolean): Promise<LoadedSettings> {
  if (!enabled) return { settings: new Map(), ...((await readOptional(path)) === undefined ? {} : { ignored: true as const }) };
  const recordPath = recoveryRecordPath(path);
  let pending = await readRecovery(recordPath);
  let current = await readOptional(path);
  if (current === undefined && pending?.kind === "restored-previous") {
    const previous = await readOptional(`${path}.prev`);
    if (previous !== undefined && tryLoad(previous, policy, validate).ok) {
      await writeFileAtomically(path, previous);
      current = previous;
    } else {
      pending = { ...pending, kind: "set-aside" };
    }
  }
  if (current === undefined) return { settings: new Map(), ...(pending === undefined ? {} : { recovery: pending }) };
  const tried = tryLoad(current, policy, validate);
  if (tried.ok) return { settings: tried.settings, ...(pending === undefined ? {} : { recovery: pending }) };

  const rejectedPath = `${path}.rejected`;
  const previous = await readOptional(`${path}.prev`);
  const fallback = previous === undefined ? undefined : tryLoad(previous, policy, validate);
  const recovery: SettingsRecovery = fallback?.ok && previous !== undefined
    ? { kind: "restored-previous", rejectedPath, reason: tried.reason, revertedKeys: keysWithDifferentLines(current, previous) }
    : { kind: "set-aside", rejectedPath, reason: tried.reason };
  // 退避より先に記録する理由: 退避や戻しの途中で落ちても、次の起動で知らせと戻しをやり直せるようにするため
  await writeFileAtomically(recordPath, JSON.stringify(recovery));
  await rename(path, rejectedPath);
  if (fallback?.ok && previous !== undefined) {
    await writeFileAtomically(path, previous);
    return { settings: fallback.settings, recovery };
  }
  return { settings: new Map(), recovery };
}

/** チーフに知らせを渡したあとに呼ぶ */
export async function clearSettingsRecovery(path: string): Promise<void> {
  await rm(recoveryRecordPath(path), { force: true });
}

function recoveryRecordPath(path: string): string {
  return `${path}.recovery.json`;
}

async function readRecovery(recordPath: string): Promise<SettingsRecovery | undefined> {
  const content = await readOptional(recordPath);
  if (content === undefined) return undefined;
  try {
    const parsed = JSON.parse(content) as Partial<SettingsRecovery>;
    if ((parsed.kind === "restored-previous" || parsed.kind === "set-aside") && typeof parsed.rejectedPath === "string" && typeof parsed.reason === "string") {
      const revertedKeys = Array.isArray(parsed.revertedKeys) ? parsed.revertedKeys.filter((key): key is SettingKey => (SETTING_KEYS as readonly string[]).includes(key)) : undefined;
      return { kind: parsed.kind, rejectedPath: parsed.rejectedPath, reason: parsed.reason, ...(revertedKeys === undefined ? {} : { revertedKeys }) };
    }
  } catch {
    // 壊れた記録も、退避したことだけは知らせる
  }
  return { kind: "set-aside", rejectedPath: "", reason: "退避の記録が壊れていました" };
}

/**
 * 退避したファイルと前の中身で、値の違う許可リストの鍵を返す。
 * 退避したファイルは parseSettingsFile を通らないことがあるので、KEY=値 の行だけを緩く拾って比べる。
 * 鍵だけを返す理由: 戻ったことで広がった読ませる場所・つなげる先を主人が確かめられるように、ただし値は知らせに写さないため
 */
function keysWithDifferentLines(rejected: string, previous: string): SettingKey[] {
  const loose = (content: string) => {
    const values = new Map<string, string>();
    for (const line of content.split("\n")) {
      const match = /^\s*([A-Z0-9_]+)\s*=(.*)$/.exec(line);
      if (match) values.set(match[1]!, match[2]!.trim());
    }
    return values;
  };
  const before = loose(rejected);
  const after = loose(previous);
  return SETTING_KEYS.filter((key) => before.get(key) !== after.get(key)).sort();
}

function tryLoad(content: string, policy: SettingsPolicy, validate: StartupValidate): { ok: true; settings: Settings } | { ok: false; reason: string } {
  try {
    const settings = parseSettingsFile(content, policy);
    validate(Object.fromEntries(settings));
    return { ok: true, settings };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** 主人に #main で直接見せる文。チーフのセッションを通さないので、チーフが読む前に banto が落ちても届く。値は入れていない */
export function settingsRecoveryOwnerMessage(recovery: SettingsRecovery): string {
  const what =
    recovery.kind === "restored-previous"
      ? "change_settings で書く前の中身に戻して動いています"
      : "設定のファイル無し（env ファイルと既定の値だけ）で動いています";
  const where = recovery.rejectedPath === "" ? "" : `壊れたファイルは ${recovery.rejectedPath} に退避しました。`;
  return `⚠️ banto の設定のファイルが読めないか、その設定では立ち上がれなかったので、${what}。${where}\n理由: ${recovery.reason.replaceAll("`", "'")}${revertedKeysMessage(recovery)}`;
}

function revertedKeysMessage(recovery: SettingsRecovery): string {
  const reverted = recovery.revertedKeys ?? [];
  if (reverted.length === 0) return "";
  const widened = widenedKeys(recovery);
  const warning =
    widened.length === 0
      ? ""
      : `\n${widened.join(", ")} は、担当に読ませる場所・つなげる先です。外したはずの場所が戻って、広がっている場合があります。mcp__banto__settings で確かめ、要らなければ change_settings で外し直してください。`;
  return `\n前の値に戻った鍵: ${reverted.join(", ")}${warning}`;
}

function widenedKeys(recovery: SettingsRecovery): SettingKey[] {
  return (recovery.revertedKeys ?? []).filter((key) => LIST_SETTING_KEYS.has(key));
}

/** チーフに渡す知らせ。理由は parseSettingsFile と loadWorkerConfig の文で、値は入れていない */
export function settingsRecoveryNotice(recovery: SettingsRecovery): string {
  const reverted = recovery.revertedKeys === undefined ? "" : ` reverted="${recovery.revertedKeys.join(",")}" widened="${widenedKeys(recovery).join(",")}"`;
  return `<settings-recovered kind="${recovery.kind}" rejected="${escapeAttribute(recovery.rejectedPath)}"${reverted}>${escapeAttribute(recovery.reason)}</settings-recovered>`;
}

/** change_settings が承認を得て書いた中身の写し。起動のときに、道具の外で書き換えられていないかを比べる */
export function approvedSettingsPath(path: string): string {
  return `${path}.approved`;
}

/**
 * 設定のファイルが、change_settings が承認を得て書いた中身と違えば、値の違う鍵を返す（値の違いが無ければ空の並び）。同じか、ファイルが無ければ undefined。
 * 書き換えを止めるのではなく見つける理由: 主人が手で書くのも正しい道（移行の手順）で、起動のときに道具の外の書き換えか主人の書き換えかを見分けられないため。
 * 見つけたら主人に直接知らせ、主人が自分で書いたのでなければ確かめてもらう
 */
export async function findEditOutsideTool(path: string): Promise<SettingKey[] | undefined> {
  const current = await readOptional(path);
  if (current === undefined) return undefined;
  const approved = (await readOptional(approvedSettingsPath(path))) ?? "";
  if (current === approved) return undefined;
  return keysWithDifferentLines(approved, current);
}

/** 道具の外の書き換えを主人に知らせたあとに呼ぶ。同じ書き換えを立ち上がるたびに知らせないため */
export async function acknowledgeSettingsEdit(path: string): Promise<void> {
  const current = await readOptional(path);
  if (current === undefined) return;
  await writeFileAtomically(approvedSettingsPath(path), current);
}

/** 主人に #main で直接見せる文。値は入れていない */
export function settingsEditedOutsideOwnerMessage(keys: readonly SettingKey[]): string {
  const changed = keys.length === 0 ? "鍵の値は変わっていません（コメントや空行だけの違い）" : `値の違う鍵: ${keys.join(", ")}`;
  const widened = keys.filter((key) => LIST_SETTING_KEYS.has(key));
  const warning =
    widened.length === 0
      ? ""
      : `\n${widened.join(", ")} は、担当に読ませる場所・つなげる先です。承認していない場所が足されて、広がっている場合があります。`;
  return `⚠️ banto の設定のファイルが、change_settings の外で書き換えられています（最後に承認した中身と違います）。ご自分で書いたのでなければ、設定のファイルを確かめてください。\n${changed}${warning}`;
}

/** sandbox が off で設定のファイルを読まなかったときに、主人に #main で直接見せる文 */
export function settingsIgnoredOwnerMessage(path: string): string {
  return `⚠️ BANTO_BASH_SANDBOX が off なので、banto の設定のファイル（${path}）を読まずに、env ファイルと既定の値だけで動いています。sandbox が off だとチーフの Bash が設定のファイルを直接書けて、主人の承認を通らない変更を見分けられないためです。change_settings も使えません。設定のファイルの値を効かせるには、env ファイルに移すか、BANTO_BASH_SANDBOX を on にしてください。`;
}

/** チーフに渡す知らせ。値は入れていない */
export function settingsEditedOutsideNotice(keys: readonly SettingKey[]): string {
  const widened = keys.filter((key) => LIST_SETTING_KEYS.has(key));
  return `<settings-edited-outside keys="${keys.join(",")}" widened="${widened.join(",")}" />`;
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * 一時のファイルに書いて fsync してから rename し、ディレクトリも fsync する。
 * 書く途中や rename の直後に落ちても、半端な設定のファイルや空のファイルで banto が立ち上がらないようにするため
 */
export async function writeFileAtomically(path: string, content: string): Promise<void> {
  const dir = posix.dirname(path);
  await mkdir(dir, { recursive: true });
  const tmp = `${path}.tmp`;
  const file = await open(tmp, "w", 0o644);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(tmp, path);
  const directory = await open(dir, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/**
 * 担当の sandbox に渡す、読ませる場所。
 * 設定のファイルから来たものだけ、ディスクの上で確かめ直し、合わないものは外して onSkip で知らせる。
 * env ファイルから来たものに当てない理由: 移行で、今まで読めた場所が主人の知らないうちに読めなくならないようにするため。
 * env ファイルは主人だけが書くので、今までどおりの確かめ（絶対パス）だけにする
 */
export async function workerReadPathsToUse(
  paths: readonly string[],
  { fromSettingsFile, check, onSkip }: { fromSettingsFile: boolean; check: (path: string) => Promise<string | undefined>; onSkip: (path: string, problem: string) => void },
): Promise<string[]> {
  if (!fromSettingsFile) return [...paths];
  const kept: string[] = [];
  for (const path of paths) {
    const problem = await check(path);
    if (problem === undefined) kept.push(path);
    else onSkip(path, problem);
  }
  return kept;
}
