import { readFile, rm } from "node:fs/promises";
import { denialMessage, type ApprovalOutcome } from "../worker/approval";
import {
  applySettings,
  isSettingKey,
  LIST_SETTING_KEYS,
  parseSettingsFile,
  SETTING_KEYS,
  updateSettingsContent,
  validateSetting,
  writeFileAtomically,
  approvedSettingsPath,
  type SettingKey,
  type Settings,
  type SettingsPolicy,
} from "../settings";
import { escape } from "./prompt";
import type { ToolResult } from "./tools";

type Env = Record<string, string | undefined>;

/** チーフが渡す変更。set は値をまるごと、add と remove は並びの鍵にカンマ区切りの要素を足し引き、unset は設定のファイルから消す */
export type SettingChange = { key: string; op: "set" | "add" | "remove" | "unset"; value?: string };

export type ChangeSettingsDeps = {
  /** 設定のファイル（<state>/settings/banto.env） */
  path: string;
  /** 書いたことを、立ち上がり直したあとにチーフへ知らせるための記録 */
  appliedPath: string;
  /** 起動のときの env（設定のファイルを重ねる前）。いま効いている値の出どころを見せるのに使う */
  baseline: Env;
  policy: SettingsPolicy;
  /** 変えたあとの env で banto が立ち上がれるかを確かめる。立ち上がれなければ投げる */
  validateConfig: (env: Env) => void;
  /** 監督役がデプロイの途中か */
  deployRunning: () => Promise<boolean>;
  /** 読ませる場所が、ディスクの上で symlink でない実在の場所か（checkReadPathOnDisk）。合わなければ理由を返す */
  checkReadPath: (path: string) => Promise<string | undefined>;
  log: (message: string, fields: Record<string, unknown>) => void;
  /** 主人に #main のカードで、この差分を書いてよいか尋ねる */
  askOwner: (input: Record<string, unknown>) => Promise<ApprovalOutcome>;
  /** banto を立ち上げ直すよう頼む。止まるのを待たずに戻る */
  restart: () => Promise<void>;
  /** カードに見せられる入力の長さ（JSON にした文字数）。これを超える差分は、末尾が隠れるので尋ねない */
  maxCardChars: number;
  /** チーフの Bash の sandbox が on か。off なら、設定のファイルは起動のときに読まれないので、書かずに断る */
  bashSandboxEnabled: boolean;
};

const SANDBOX_OFF_REFUSAL =
  "BANTO_BASH_SANDBOX が off なので、設定のファイルは使えません（banto は起動のときに読みません）。書いても効かないので書きませんでした。変えたい値は、主人に env ファイルで変えてもらうよう伝えてください";
const SOURCE_FILE = "設定のファイル";
const SOURCE_ENV = "env ファイルか既定";

/**
 * チーフの change_settings の道具（ADR-0033）。秘匿値でない設定を、主人がカードで差分を見て許したときだけ書き、banto を立ち上げ直す。
 * SDK の承認に任せず道具の中で尋ねる理由は deploy と同じ: チーフは auto で動くので、分類器が主人に尋ねずに通しうるため。
 *
 * カードを出す前に書く中身（文字列）を決めておき、許されたらそれだけを書く。チーフはカードのあとに中身を差し替えられない。
 * 書く直前に、カードの元にしたファイルの中身と今の中身を比べ、違えば書かない。主人が見た差分と違う結果を残さないため。
 */
export function createChangeSettingsHandler(deps: ChangeSettingsDeps) {
  // 承認を待つあいだに次の変更を受けない理由: 先に出したカードの差分が、後の変更の書き込みで古くなるため
  let busy = false;
  return async ({ changes }: { changes: SettingChange[] }): Promise<ToolResult> => {
    if (busy) return failure("別の設定の変更が、主人の承認を待っています。その結果が出てから呼び直してください");
    busy = true;
    try {
      return await change(deps, changes);
    } finally {
      busy = false;
    }
  };
}

async function change(deps: ChangeSettingsDeps, changes: SettingChange[]): Promise<ToolResult> {
  if (!deps.bashSandboxEnabled) return failure(SANDBOX_OFF_REFUSAL);
  if (changes.length === 0) return failure("changes が空です");
  const seen = new Set<string>();
  for (const { key } of changes) {
    if (!isSettingKey(key)) return failure(`${key} は書けない鍵です。秘匿値や、このリストに無い鍵は主人が env ファイルで変えます。書けるのは ${SETTING_KEYS.join(", ")} です`);
    if (seen.has(key)) return failure(`${key} が 2 度あります。1 つにまとめてください`);
    seen.add(key);
  }

  const before = await readSettingsFile(deps.path);
  let current: Settings;
  try {
    current = parseSettingsFile(before, deps.policy);
  } catch (error) {
    return failure(`設定のファイルが壊れているので、書き換えませんでした: ${errorText(error)}。主人に直してもらってください`);
  }

  const next = new Map<SettingKey, string | undefined>();
  for (const request of changes) {
    const key = request.key as SettingKey;
    const value = nextValue(key, request, current, deps.baseline);
    if (typeof value === "object") return failure(value.error);
    if (value !== undefined) {
      const error = validateSetting(key, value, deps.policy);
      if (error !== undefined) return failure(error);
    }
    next.set(key, value);
  }

  const after = updateSettingsContent(before, next);
  if (after === before) return failure("設定のファイルは変わりません。書くことがないので、主人に尋ねませんでした");
  const afterSettings = parseSettingsFile(after, deps.policy);
  for (const [index, path] of (afterSettings.get("BANTO_WORKER_BASH_SANDBOX_READ_PATHS") ?? "").split(",").filter((item) => item !== "").entries()) {
    const error = await deps.checkReadPath(path);
    if (error !== undefined) return failure(`BANTO_WORKER_BASH_SANDBOX_READ_PATHS の ${index + 1} 番目の要素: ${error}`);
  }
  try {
    deps.validateConfig(applySettings(deps.baseline, afterSettings));
  } catch (error) {
    return failure(`変えたあとの設定では banto が立ち上がれないので、書きませんでした: ${errorText(error)}`);
  }
  // デプロイの途中を断る理由: 監督役が新しいリリースの起動を見張っているあいだに立ち上げ直すと、起動の確かめや巻き戻しを乱すため
  if (await deps.deployRunning()) return failure("banto のデプロイの途中なので、書きませんでした。<deploy-report> が届いてから呼び直してください");

  const keys = [...next.keys()];
  const card = settingsCardInput(deps.path, keys, current, afterSettings, deps.baseline);
  if (JSON.stringify(card, null, 2).length > deps.maxCardChars) {
    return failure("差分が長くてカードに収まらないので、主人に尋ねませんでした。変更を分けて、1 回に変える鍵や要素を減らしてください");
  }
  const outcome = await deps.askOwner(card);
  if (outcome.kind !== "allow") return failure(`${denialMessage(outcome)}。設定のファイルは書き換えていません`);

  // 比べてから書くまでの間に割り込む書き手は、この道具（busy で 1 つずつ）と主人の手だけ
  if ((await readSettingsFile(deps.path)) !== before) {
    return failure("カードを出したあとに設定のファイルが変わったので、書きませんでした。新しい中身を読み直して、呼び直してください");
  }
  // 承認のあとにもう一度確かめる理由: 承認を待つ（最大 1 時間）あいだにデプロイが始まると、その起動の見張りの最中に立ち上げ直すことになるため
  if (await deps.deployRunning()) return failure("承認を待つあいだに banto のデプロイが始まったので、書きませんでした。<deploy-report> が届いてから呼び直してください");
  try {
    // 前の中身を残す理由: 書いた設定で banto が立ち上がれないとき、起動のときにこれに戻すため（loadSettingsAtStartup）
    await writeFileAtomically(`${deps.path}.prev`, before);
    // 承認の記録を本体より先に書く理由: 本体を書いたあとに記録で失敗すると、主人が承認した中身を、次の起動で「道具の外の書き換え」と誤って知らせるため
    await writeFileAtomically(approvedSettingsPath(deps.path), after);
    try {
      await writeFileAtomically(deps.path, after);
    } catch (error) {
      await writeFileAtomically(approvedSettingsPath(deps.path), before).catch((restoreError: unknown) =>
        deps.log("settings approved record not restored", { path: deps.path, error: errorText(restoreError) }),
      );
      throw error;
    }
  } catch (error) {
    deps.log("settings write failed", { keys, path: deps.path, error: errorText(error) });
    return failure(`設定のファイルを書けませんでした: ${errorText(error)}。立ち上げ直していません。主人に伝えてください`);
  }
  deps.log("settings changed", { keys, approvedBy: outcome.by, path: deps.path });
  // 立ち上げ直す前に記録する理由: 立ち上げ直しで道具の結果がチーフに届かなくても、立ち上がったあとに知らせるため
  // 書けなくても立ち上げ直す理由: 承認された設定はもう書いたので、知らせが欠けても効かせるほうを選ぶため
  await writeFileAtomically(deps.appliedPath, JSON.stringify({ keys, appliedAt: new Date().toISOString() })).catch((error: unknown) =>
    deps.log("settings applied record not written", { path: deps.appliedPath, error: errorText(error) }),
  );
  try {
    await deps.restart();
  } catch (error) {
    deps.log("settings restart failed", { error: errorText(error) });
    return failure(
      `設定のファイルに書き込みましたが、banto を立ち上げ直せませんでした: ${errorText(error)}。次に banto が立ち上がったときに効きます。主人に伝えてください`,
    );
  }
  return {
    content: [
      {
        type: "text",
        text: "設定のファイルに書き込み、banto の立ち上げ直しを頼みました。まもなくこのセッションは止まります。立ち上がり直すと <settings-applied> が届くので、それを受けて主人に一言伝え、続きを始めてください",
      },
    ],
  };
}

function nextValue(key: SettingKey, request: SettingChange, current: Settings, baseline: Env): string | undefined | { error: string } {
  if (request.op === "unset") return undefined;
  if (request.value === undefined) return { error: `${key} の ${request.op} には value が要ります` };
  if (request.op === "set") return request.value;
  if (!LIST_SETTING_KEYS.has(key)) return { error: `${key} は並びの鍵ではないので、${request.op} は使えません。set を使ってください` };
  const effective = current.get(key) ?? baseline[key] ?? "";
  const items = splitList(effective);
  const given = splitList(request.value);
  if (given.length === 0) return { error: `${key} の ${request.op} に要素がありません` };
  if (request.op === "add") return [...items, ...given.filter((item) => !items.includes(item))].join(",");
  const rest = items.filter((item) => !given.includes(item));
  // env にも値があるときに空で残す理由: 行を消すと env の値が効き戻り、除いたはずの要素が残るため
  if (rest.length === 0) return baseline[key] ? "" : undefined;
  return rest.join(",");
}

function splitList(value: string): string[] {
  return value === "" ? [] : value.split(",");
}

/** 主人のカードに出す入力。ファイルの差分はそのまま、効く値は出どころを添えて見せる */
export function settingsCardInput(path: string, keys: SettingKey[], before: Settings, after: Settings, baseline: Env): Record<string, unknown> {
  const diff: string[] = [];
  const effective: { key: SettingKey; before: string; after: string }[] = [];
  for (const key of keys) {
    const old = before.get(key);
    const updated = after.get(key);
    if (old !== undefined) diff.push(`-${key}=${old}`);
    if (updated !== undefined) diff.push(`+${key}=${updated}`);
    effective.push({ key, before: describe(key, before, baseline), after: after.has(key) ? (updated ?? "") : describe(key, after, baseline) });
  }
  return {
    file: path,
    diff,
    effective,
    apply: "許可すると設定のファイルに書き、banto を立ち上げ直します（動いている担当は止め、立ち上がったあと続きから再開します）",
  };
}

function describe(key: SettingKey, settings: Settings, baseline: Env): string {
  const fromFile = settings.get(key);
  if (fromFile !== undefined) return `${fromFile}（${SOURCE_FILE}）`;
  const fromEnv = baseline[key];
  if (fromEnv !== undefined && fromEnv !== "") return `${fromEnv}（${SOURCE_ENV}）`;
  return "（未設定）";
}

export type ShowSettingsDeps = { path: string; baseline: Env; policy: SettingsPolicy; bashSandboxEnabled: boolean };

/** チーフの settings の道具。書ける鍵ごとに、いま設定のファイルと env から効く値と出どころを返す。許可リストの外の鍵は返さない */
export function createShowSettingsHandler(deps: ShowSettingsDeps) {
  return async (): Promise<ToolResult> => {
    let settings: Settings = new Map();
    if (deps.bashSandboxEnabled) {
      try {
        settings = parseSettingsFile(await readSettingsFile(deps.path), deps.policy);
      } catch (error) {
        return failure(`設定のファイルが壊れています: ${errorText(error)}`);
      }
    }
    const lines = SETTING_KEYS.map((key) => {
      const shown = describe(key, settings, deps.baseline);
      return shown === "（未設定）" ? `${key}${shown}` : `${key}=${shown}`;
    });
    const notes = deps.bashSandboxEnabled
      ? [`設定のファイル: ${deps.path}（両方にある鍵は設定のファイルが勝ちます。書き換えは banto が次に立ち上がったときから効きます）`]
      : [`BANTO_BASH_SANDBOX が off なので、設定のファイル（${deps.path}）は読んでいません。上は env ファイルか既定の値で、change_settings も使えません。*_BASH_SANDBOX_* の鍵もいまは効きません`];
    return { content: [{ type: "text", text: [...lines, "", ...notes].join("\n") }] };
  };
}

/**
 * change_settings が書いた記録があれば、<settings-applied> の知らせにして返し、記録を消す。
 * 記録が壊れていれば知らせずに消す（中身はチーフに渡さない）
 */
export async function takeSettingsApplied(path: string, warn: (message: string, fields: Record<string, unknown>) => void = (message, fields) => console.warn(message, fields)): Promise<string | undefined> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // 知らせる前に消す理由: 消せないまま知らせると、立ち上がるたびに同じ知らせを渡し続けるため
  await rm(path, { force: true });
  let keys: unknown;
  try {
    keys = (JSON.parse(content) as { keys?: unknown }).keys;
  } catch {
    warn("settings applied record is invalid; dropped", { path });
    return undefined;
  }
  if (!Array.isArray(keys) || !keys.every((key): key is string => typeof key === "string" && isSettingKey(key))) {
    warn("settings applied record is invalid; dropped", { path });
    return undefined;
  }
  return `<settings-applied keys="${escape(keys.join(","))}" />`;
}

async function readSettingsFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
