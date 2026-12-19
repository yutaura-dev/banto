import { open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { AgentDefinition, AgentId } from "./agent-definition";
import {
  FIELD_KEYS,
  fieldsHash,
  inspectDefinition,
  narrowerRepos,
  planChanges,
  reachableDelegators,
  repoAllowed,
  type ChannelLookup,
  type ChannelRef,
  type FieldKey,
  type FieldValues,
  type LineContext,
  type PermissionFields,
  type Rejections,
  type WithinLine,
} from "./agent-definition-policy";
import { basename, dirname, join } from "node:path";
import { PERSONA_ROLES, plainText } from "./persona";
import type { ApprovalOutcome } from "./worker/approval";

/**
 * 段 2 で振る舞いに効かせる欄。ほかの権限の欄（チャンネル・merge_repos・delegates_to・questions_to・checkin・skills）は、
 * 検査してカードを通し、覚えるところまでで、振る舞いはまだ変えない（チャンネルは段 6、関係と merge_repos は段 5、checkin は段 4 で効かせる）
 */
export type EffectiveFields = { tools: { banto: readonly string[]; disallow: readonly string[] }; repos: readonly string[] };

/**
 * 一度も主人が許していない欄の、振る舞いの値。段 1 までコードが決めていた値（今の振る舞い）で、banto の PR とデプロイを通ったもの。
 * 覚えた定義が無いあいだ（この段を入れた直後と、記録が読めないとき）も、今の振る舞いより広げずに動かすため（定義がこれより狭ければ、定義の値が効く）
 */
export const DEFINITION_BASELINE: Record<AgentId, EffectiveFields> = {
  // BANTO_TOOL_LIMITS を参照しない理由: 上限に道具を足す PR が、主人のカードを通さずに初回の既定まで広げないようにするため
  chief: { tools: { banto: ["reply", "post", "post_image", "delegate", "continue", "answer", "settings", "change_settings", "deploy", "nixos_switch"], disallow: [] }, repos: [] },
  developer: { tools: { banto: ["env_keys"], disallow: [] }, repos: ["*"] },
};

/**
 * 記録が壊れた・読めないあいだの、記録の無い欄の値。チーフは主人と話して相談に答えるだけ、担当は道具もリポジトリも無し。
 * 段 1 の値にしない理由: 記録が消えると、主人が拒んで狭いままにした値より広く戻ってしまうため
 */
export const DEFINITION_MINIMUM: Record<AgentId, EffectiveFields> = {
  chief: { tools: { banto: ["reply", "post", "answer"], disallow: [] }, repos: [] },
  developer: { tools: { banto: [], disallow: [] }, repos: [] },
};

const RELEASE_SHA = /^[0-9a-f]{40}$/;

/**
 * 定義の出どころ。デプロイのリリース（<state>/releases/<sha>）から動いていればその sha、そうでなければ checkout のコミット。
 * 定義は今は banto のリポジトリの中にあるので、動いている banto の版がそのまま定義の版になる
 */
export async function definitionSource(root: string, head: () => Promise<string>): Promise<string> {
  const name = basename(root);
  if (RELEASE_SHA.test(name)) return `release ${name}`;
  try {
    const sha = (await head()).trim();
    if (RELEASE_SHA.test(sha)) return `commit ${sha}`;
  } catch {
    // 引けなくても止めない。出どころは記録と主人への見せ方にだけ使う
  }
  return "checkout（コミットを引けませんでした）";
}

const NOT_YET_EFFECTIVE: readonly FieldKey[] = ["channels.listen", "channels.post", "checkin", "merge_repos", "delegates_to", "questions_to", "skills"];

/** 最後に効いた定義。欄ごとに、効かせた値と、その値がどこから来たか（リリースの sha など）を覚える */
type AgentRecord = { fields: PermissionFields; sources: Partial<Record<FieldKey, string>> };

type StoreData = {
  agents: Partial<Record<AgentId, AgentRecord>>;
  /** 主人がカードで拒んだ中身の hash。同じ中身のまま、立ち上がるたびにカードを出し直さないため */
  denied: Partial<Record<AgentId, string>>;
  /** 線を越える欄を #main に知らせた中身の hash。同じ中身で知らせを繰り返さないため */
  noticed: Partial<Record<AgentId, string>>;
  /**
   * 壊れた記録から書き直した印。記録の無い欄を、段 1 の値でなく最低限の値で動かし続けるため
   * （壊れたあとに一部の agent だけ許して書き直しても、まだ許していない agent が初回の値に戻らないように）
   */
  afterCorruption?: true;
  /**
   * 最低限の値に倒れているあいだに、主人が答えた（拒んだ・期限が切れた）時刻。拒んだ中身の出し直しを 24 時間に一度までにするため
   */
  askedAt?: Partial<Record<AgentId, number>>;
};

/** 最後に知らせた状態の中身と時刻 */
export type NoticeWindowEntry = { hash: string; at: number };

function emptyData(): StoreData {
  return { agents: {}, denied: {}, noticed: {} };
}

/**
 * 記録の形の版。形を変えたら上げる。
 * 版を持つ理由: ロールバックした古い版が新しい形の記録を読んだとき、壊れた扱いにして最低限の値に落ちず、読める欄だけで動けるようにするため
 */
const STORE_VERSION = 1;
// 読み直す回数。一時的な I/O エラーで、記録を読めない扱い（最低限の値で動き、カードも出さない）にしないため
const READ_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 200;
const KEEP_CORRUPT_COPIES = 3;

/**
 * 記録を読んだ結果。
 * - fresh: 一度も書いた印が無く、記録も無い（本当の初回）
 * - ok: 読めた
 * - newer: 自分より新しい版の記録。読み取り専用で、読める欄だけを使う
 * - corrupt: 印があるのに記録が無い、または形が誤っている。記録が無い欄は最低限の値で動き、カードで許されたら書き直す
 * - unreadable: I/O エラーで読めない。上書きせず、最低限の値で動き、カードも出さない
 */
export type StoreState =
  | { kind: "fresh"; data: StoreData }
  | { kind: "ok"; data: StoreData }
  | { kind: "newer"; data: StoreData; version: number; dropped: Dropped }
  | { kind: "corrupt"; data: StoreData; reason: string }
  | { kind: "unreadable"; data: StoreData; reason: string };

export type StoreOptions = { retryDelayMs?: number; now?: () => Date };

/** 新しい版の記録で、形が読めずに落とした欄 */
export type Dropped = Partial<Record<AgentId, readonly FieldKey[]>>;

type Classified =
  | { kind: "fresh"; markerWritten: false }
  | { kind: "ok" | "newer"; markerWritten: boolean; parsed: Parsed; text: string }
  | { kind: "corrupt"; markerWritten: boolean; reason: string; text?: string }
  | { kind: "unreadable"; reason: string };

type Parsed = { version: number; data: StoreData; dropped: Dropped };

type ReadResult = { kind: "text"; text: string } | { kind: "missing" } | { kind: "error"; error: string };

/**
 * 最後に効いた定義を覚えるファイル（state の直下の agent-definitions-applied.json）と、一度でも書いた印のファイル。
 * state の直下に置く理由: チーフも担当も書けない場所なので、定義を書き換えた側が、比べる基準まで合わせられないようにするため（ADR-0037）。
 * 印を別のファイルにする理由: 記録だけが消えたときに、本当の初回（段 1 の値で動く）と見分けて、狭いほう（最低限の値）に倒すため
 */
export class AppliedDefinitionStore {
  private state: Promise<StoreState> | undefined;
  private saving: Promise<void> = Promise.resolve();
  private markerWritten = false;

  constructor(
    private readonly path: string,
    private readonly markerPath: string,
    private readonly warn: (message: string, fields?: Record<string, unknown>) => void,
    private readonly options: StoreOptions = {},
  ) {}

  load(): Promise<StoreState> {
    this.state ??= this.read();
    return this.state;
  }

  /** 記録を書く。書けなければ投げる。初めて書くときは、記録より先に印を書く */
  save(data: StoreData): Promise<void> {
    const next = this.saving.then(async () => {
      if (!this.markerWritten) {
        await writeDurably(this.markerPath, JSON.stringify({ written: true }));
        this.markerWritten = true;
      }
      await writeDurably(this.path, JSON.stringify({ version: STORE_VERSION, ...data }));
    });
    this.saving = next.catch(() => {});
    return next;
  }

  /**
   * 記録を読み直して、分類だけを返す。書かず、写しも作らず、load で読んだ状態も変えない。
   * 読めない記録が読めるようになったかを確かめ、立ち上げ直しのきっかけにだけ使うため（読み直した結果をプロセスの中で効かせない）
   */
  async probe(): Promise<StoreState["kind"]> {
    return (await this.classify()).kind;
  }

  private async read(): Promise<StoreState> {
    const found = await this.classify();
    switch (found.kind) {
      case "unreadable":
        return this.unreadable(found.reason);
      case "fresh":
        return { kind: "fresh", data: emptyData() };
      case "corrupt":
        this.markerWritten = found.markerWritten;
        return this.corrupt(found.reason, found.text);
      case "ok":
        this.markerWritten = found.markerWritten;
        return { kind: "ok", data: found.parsed.data };
      case "newer": {
        this.markerWritten = found.markerWritten;
        if (Object.keys(found.parsed.dropped).length > 0) {
          this.warn("agent definitions record is newer and has fields this version cannot read; they run with the minimum values", { path: this.path });
          // 写しに失敗しても進める理由: 新しい版の記録は読み取り専用で上書きしないので、元のファイルが残るため
          await this.keepCopy(found.text).catch((error: unknown) => this.warn("copying the newer agent definitions record failed", { error: errorText(error) }));
        }
        return { kind: "newer", data: found.parsed.data, version: found.parsed.version, dropped: found.parsed.dropped };
      }
    }
  }

  private async classify(): Promise<Classified> {
    const marker = await this.readText(this.markerPath);
    if (marker.kind === "error") return { kind: "unreadable", reason: `書いた印を読めません（${marker.error}）` };
    const markerWritten = marker.kind === "text";
    const record = await this.readText(this.path);
    if (record.kind === "error") return { kind: "unreadable", reason: record.error };
    if (record.kind === "missing") return markerWritten ? { kind: "corrupt", markerWritten, reason: "一度書いた印があるのに、記録がありません" } : { kind: "fresh", markerWritten };
    try {
      const parsed = parseStore(JSON.parse(record.text));
      return { kind: parsed.version > STORE_VERSION ? "newer" : "ok", markerWritten, parsed, text: record.text };
    } catch (error) {
      return { kind: "corrupt", markerWritten, reason: errorText(error), text: record.text };
    }
  }

  private async readText(path: string): Promise<ReadResult> {
    let last: unknown;
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      try {
        return { kind: "text", text: await readFile(path, "utf8") };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
        last = error;
        await Bun.sleep(this.options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
      }
    }
    return { kind: "error", error: errorText(last) };
  }

  private async corrupt(reason: string, text?: string): Promise<StoreState> {
    this.warn("agent definitions record is broken; fields without a record run with the minimum values", { path: this.path, reason });
    if (text !== undefined) {
      try {
        await this.keepCopy(text);
      } catch (error) {
        // 読み取り専用にする理由: 写しを残せないまま書き直すと、壊れた中身を確かめられなくなるため
        return this.unreadable(`壊れた記録の写しを残せません（${errorText(error)}）`);
      }
    }
    return { kind: "corrupt", data: emptyData(), reason };
  }

  private unreadable(reason: string): StoreState {
    this.warn("agent definitions record is unreadable; running read-only with the minimum values", { path: this.path, reason });
    return { kind: "unreadable", data: emptyData(), reason };
  }

  /** 壊れた記録の写しを時刻つきで残し、新しいものから数個だけ残す。写しで state が膨らまないようにするため */
  private async keepCopy(text: string): Promise<void> {
    const stamp = (this.options.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
    const prefix = `${basename(this.path)}.corrupt-`;
    await writeFile(`${this.path}.corrupt-${stamp}`, text);
    const dir = dirname(this.path);
    const copies = (await readdir(dir)).filter((name) => name.startsWith(prefix)).sort();
    await Promise.all(copies.slice(0, -KEEP_CORRUPT_COPIES).map((name) => unlink(join(dir, name))));
  }
}

/**
 * tmp に書いて fsync し、rename し、ディレクトリも fsync する。電源が落ちても、前の中身か新しい中身のどちらかが残るようにするため。
 * tmp の名前を決め打ちにする理由: 書き込みは 1 本ずつ並べるので重ならず、state の直下の *.json.tmp としてチーフの書き込みの deny に当たるため
 */
async function writeDurably(path: string, text: string): Promise<void> {
  const tmp = `${path}.tmp`;
  const file = await open(tmp, "w");
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(tmp, path);
  const dir = await open(dirname(path), "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/**
 * 記録を読む。同じ版までは、形の誤りを一つでも見つけたら投げる（壊れた扱い）。
 * 新しい版は、形の読めない欄を落として dropped に挙げる（落とした欄は、壊れたときと同じく最低限の値と定義の狭いほうで動く）
 */
function parseStore(value: unknown): Parsed {
  if (!isObject(value)) throw new Error("記録が key: value の形ではありません");
  const { version, agents, denied, noticed, afterCorruption, askedAt } = value;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw new Error("記録の版がありません");
  const lenient = version > STORE_VERSION;
  const dropped: Record<string, FieldKey[]> = {};
  const fail = (message: string, id?: AgentId, keys: readonly FieldKey[] = FIELD_KEYS): void => {
    if (!lenient) throw new Error(message);
    for (const target of id === undefined ? PERSONA_ROLES : [id]) dropped[target] = [...new Set([...(dropped[target] ?? []), ...keys])];
  };
  if (!isObject(agents)) fail("記録の agents の形が誤っています");
  if (!isObject(denied) || !isObject(noticed)) fail("記録の denied・noticed の形が誤っています", undefined, []);
  const data = emptyData();
  if (afterCorruption === true) data.afterCorruption = true;
  else if (afterCorruption !== undefined) {
    // 新しい版で読めない形のときは、劣化している側（壊れたあとの記録）に倒す。読めないことを理由に段 1 の値へ戻さないため
    if (lenient) data.afterCorruption = true;
    else fail("afterCorruption の形が誤っています", undefined, []);
  }
  if (askedAt !== undefined && !isObject(askedAt)) fail("askedAt の形が誤っています", undefined, []);
  for (const id of PERSONA_ROLES) {
    const agent = isObject(agents) ? agents[id] : undefined;
    if (agent !== undefined) {
      if (!isObject(agent) || !isObject(agent.fields)) {
        fail(`${id} の記録の形が誤っています`, id);
      } else {
        const fields: Record<string, unknown> = {};
        const sources: Record<string, string> = {};
        for (const key of FIELD_KEYS) {
          const field = agent.fields[key];
          if (field !== undefined) {
            if (validField(key, field)) fields[key] = field;
            else fail(`${id} の ${key} の形が誤っています`, id, [key]);
          }
          const source = isObject(agent.sources) ? agent.sources[key] : undefined;
          if (typeof source === "string") sources[key] = source;
        }
        data.agents[id] = { fields: fields as PermissionFields, sources };
      }
    }
    const deniedHash = isObject(denied) ? denied[id] : undefined;
    if (typeof deniedHash === "string") data.denied[id] = deniedHash;
    else if (deniedHash !== undefined) fail(`${id} の denied の形が誤っています`, id, []);
    const noticedHash = isObject(noticed) ? noticed[id] : undefined;
    if (typeof noticedHash === "string") data.noticed[id] = noticedHash;
    else if (noticedHash !== undefined) fail(`${id} の noticed の形が誤っています`, id, []);
    const asked = isObject(askedAt) ? askedAt[id] : undefined;
    if (typeof asked === "number") (data.askedAt ??= {})[id] = asked;
    else if (asked !== undefined) fail(`${id} の askedAt の形が誤っています`, id, []);
  }
  const nonEmpty = Object.fromEntries(Object.entries(dropped).filter(([, keys]) => keys.length > 0));
  return { version, data, dropped: nonEmpty as Dropped };
}

function validField(key: FieldKey, value: unknown): boolean {
  switch (key) {
    case "checkin":
      return typeof value === "boolean";
    case "questions_to":
      return typeof value === "string";
    case "channels.listen":
    case "channels.post":
      return Array.isArray(value) && value.every((item) => isObject(item) && typeof item.name === "string" && typeof item.id === "string");
    default:
      return Array.isArray(value) && value.every((item) => typeof item === "string");
  }
}

export type DefinitionGateDeps = {
  definitions: Record<AgentId, AgentDefinition>;
  /** 主人が許したときに、定義を読み直す。カードを出したあとに中身が変わっていないかを確かめるため */
  reload: (id: AgentId) => Promise<AgentDefinition>;
  /** 一度も許されていない欄の、振る舞いの値。段 1 までコードが決めていた値（今の振る舞い）にする */
  baseline: Record<AgentId, EffectiveFields>;
  /** 記録が壊れた・読めないあいだの、記録の無い欄の値 */
  minimum: Record<AgentId, EffectiveFields>;
  toolLimits: Record<AgentId, readonly string[]>;
  allowedOrgs: ReadonlySet<string>;
  managementChannelIds: ReadonlySet<string>;
  /** チャンネル名を引き当てる表を作る。引けなければ投げる */
  resolveChannels: () => Promise<ChannelLookup>;
  store: AppliedDefinitionStore;
  source: string;
  labels: Record<AgentId, string>;
  /** 主人のカードで、権限を広げる変更を効かせてよいか尋ねる */
  ask: (id: AgentId, input: Record<string, unknown>) => Promise<ApprovalOutcome>;
  /** 線を越えた欄を断ったことを、#main に知らせる。届かなければ投げる */
  notify: (id: AgentId, text: string) => Promise<void>;
  /** 主人が許して、覚えた定義が変わったときに呼ぶ */
  onApplied?: (id: AgentId) => void | Promise<void>;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  /** チャンネルの引き当ての締め切り（ミリ秒） */
  resolveTimeoutMs?: number;
  /**
   * 劣化の知らせを抑える窓（最後に知らせた状態と時刻）の置き場所。記録の外（$XDG_RUNTIME_DIR の下）に置く。
   * 記録の外に置く理由: 知らせた時刻を残すためだけに記録を書き直さず（壊れた記録を書き直すと、壊れたあとの印が恒久になる）、読み取り専用のあいだも窓を効かせるため。
   * 無いときは、立ち上がるたびに知らせる
   */
  noticeWindow?: { read: () => Promise<NoticeWindowEntry | undefined>; write: (entry: NoticeWindowEntry) => Promise<void> };
  now?: () => number;
};

/** 振る舞いに効かせる欄。最低限の値に倒れたかを、この欄で見る */
const EFFECTIVE_KEYS = ["tools.banto", "tools.disallow", "repos"] as const;
// 最低限の値に倒れているあいだの、知らせと拒んだ中身の出し直しの間隔
const DEGRADED_REMIND_MS = 24 * 60 * 60 * 1000;
// unreadable の知らせに載せる、確かめる手順。定義から来た値を含まない固定の文なので、無害化しない
const UNREADABLE_STEPS =
  "確かめる手順: `journalctl --user -u banto.service` で `agent definitions record is unreadable` の行を見る。" +
  "`ls -l ~/.local/state/banto/agent-definitions-applied.json ~/.local/state/banto/agent-definitions-written.json` で、banto を動かすユーザーが読めるかを確かめる。" +
  "読めるようになれば、banto が自分で立ち上げ直します。";

type Inspected = { definition: AgentDefinition; fields: PermissionFields; rejected: Rejections; withinLine: WithinLine };

/**
 * 定義の権限の欄を、最後に効いた定義と比べて効かせる（ADR-0037 段 2「定義を変える道」）。
 * - 線を越える欄は断り、最後に効いた値と線の内側の値の狭いほうで動いて #main に知らせる
 * - 狭める欄と変わらない欄は、カードなしで効かせる
 * - 広げる欄は、主人がカードで許すまで、最後に効いた値（一度も許されていなければ baseline）のまま動く。どちらの場合も、いまの定義の値より広くはしない
 */
export class DefinitionGate {
  private applying: Promise<void> = Promise.resolve();
  /**
   * いま読み込んでいる定義の値。効く値をこれより広くしないために使う。
   * 断った欄も線の内側の値で入れる理由: 線を越える値が一つ混じっただけで、同じ欄で狭めた値が効かなくならないようにするため
   */
  private latest: Partial<Record<AgentId, PermissionFields>> = {};
  /** 書き込まない。新しい版の記録・読めない記録・保存に失敗したあと */
  private readOnly: boolean;
  /** 保存に失敗して読み取り専用にした理由。#main に知らせる */
  private saveFailure: string | undefined;

  private constructor(
    private readonly deps: DefinitionGateDeps,
    private data: StoreData,
    private readonly state: StoreState,
  ) {
    this.readOnly = state.kind === "newer" || state.kind === "unreadable";
  }

  /**
   * 覚えた定義を読み、チャンネルのほかの欄で、狭める変更をすぐ効かせる。
   * チャンネルを除く理由: 引き当てには Slack が要り、チーフの道具は Slack につながる前にセッションへ渡すため
   */
  static async open(deps: DefinitionGateDeps): Promise<DefinitionGate> {
    const state = await deps.store.load();
    const gate = new DefinitionGate(deps, state.data, state);
    const inspected = PERSONA_ROLES.map((id) => gate.inspect(id, deps.definitions[id], undefined));
    gate.observe(inspected);
    await gate.serial(() => gate.applyNarrowing(inspected));
    return gate;
  }

  /**
   * 効く値は、欄ごとに「覚えた値」と「いまの定義の値」のうち狭いほう。覚えた値が無い欄は、本当の初回なら段 1 の値、
   * 記録が壊れた・読めないときは最低限の値を、覚えた値の代わりに使う。
   * 狭いほうを取る理由: 記録が無い・壊れた・初回のカードが通らないあいだに、定義で狭めた値や主人が拒んだあとの値より広く動かさないため
   */
  effective(id: AgentId): EffectiveFields {
    const fields = this.data.agents[id]?.fields;
    const latest = this.latest[id];
    const fallback = (key: (typeof EFFECTIVE_KEYS)[number]): EffectiveFields => (this.fallsToMinimum(id, key) ? this.deps.minimum[id] : this.deps.baseline[id]);
    const banto = fields?.["tools.banto"] ?? fallback("tools.banto").tools.banto;
    const disallow = fields?.["tools.disallow"] ?? fallback("tools.disallow").tools.disallow;
    const repos = fields?.repos ?? fallback("repos").repos;
    return {
      tools: {
        banto: latest?.["tools.banto"] === undefined ? banto : banto.filter((name) => latest["tools.banto"]?.includes(name)),
        disallow: latest?.["tools.disallow"] === undefined ? disallow : [...new Set([...disallow, ...latest["tools.disallow"]])],
      },
      repos: latest?.repos === undefined ? repos : narrowerRepos(repos, latest.repos),
    };
  }

  /** 担当に任せてよいリポジトリか。env の org の許可リストと、効いている repos の両方で確かめる */
  allowsRepo(id: AgentId, org: string, repo: string): boolean {
    return this.deps.allowedOrgs.has(org.toLowerCase()) && repoAllowed(this.effective(id).repos, org, repo);
  }

  /**
   * repos が最低限の値に落ちているか（記録が壊れた・読めない、新しい版で読めなかった）。落ちているあいだは、断った run を消さずに保留するため
   * （一時的に壊れただけで、走っていた仕事を失わないように）
   */
  reposUncertain(id: AgentId): boolean {
    return this.data.agents[id]?.fields.repos === undefined && this.fallsToMinimum(id, "repos");
  }

  /** 許した変更を効かせる処理がすべて終わるまで待つ */
  async idle(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.applying;
      await current;
    } while (current !== this.applying);
  }

  /**
   * チャンネルも引き当てて検査し、線を越える欄を知らせ、広げる欄を主人に尋ねる。カードの答えが出るまで待つ
   */
  async review(): Promise<void> {
    await this.noticeState();
    const lookup = await this.lookupChannels();
    const inspected = PERSONA_ROLES.map((id) => this.inspect(id, this.deps.definitions[id], lookup));
    this.observe(inspected);
    await this.serial(() => this.applyNarrowing(inspected));
    await Promise.all(inspected.map((item) => this.noticeRejections(item)));
    if (this.saveFailure !== undefined) await this.tell("chief", saveFailureText(this.saveFailure));
    const graph = this.delegationGraph(inspected);
    await Promise.all(inspected.map((item) => this.askToWiden(item, graph)));
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** 記録の無い欄を、段 1 の値でなく最低限の値で動かすか。印があるあいだに、記録が壊れた・読めない・新しい版で読めなかった欄 */
  private fallsToMinimum(id: AgentId, key: FieldKey): boolean {
    if (this.state.kind === "corrupt" || this.state.kind === "unreadable" || this.data.afterCorruption === true) return true;
    return this.state.kind === "newer" && (this.state.dropped[id]?.includes(key) ?? false);
  }

  /** 記録に無く、最低限の値で動いている欄 */
  private degradedFields(id: AgentId): FieldKey[] {
    return EFFECTIVE_KEYS.filter((key) => this.data.agents[id]?.fields[key] === undefined && this.fallsToMinimum(id, key));
  }

  /**
   * 最低限の値で動いている欄があれば、agent と欄を挙げて #main に知らせる。同じ状態と欄のあいだは 24 時間に一度まで。
   * 窓を読めない・書けないときは、知らせる側に倒す
   */
  private async noticeState(): Promise<void> {
    const degraded = PERSONA_ROLES.map((id) => [id, this.degradedFields(id)] as const).filter(([, keys]) => keys.length > 0);
    if (degraded.length === 0) {
      if (this.state.kind === "newer") {
        await this.tell("chief", `agent の定義の記録が、この banto より新しい版（${this.state.version}）のものなので、読み取り専用で読みます。定義の変更のカードは出しません。`);
      }
      return;
    }
    // 壊れた直後と、壊れたあとに書き直した記録を同じ状態として数える理由: 書き直しただけで、同じ知らせを 24 時間を待たずに出し直さないため
    const kind = this.state.kind === "ok" || this.state.kind === "fresh" ? "corrupt" : this.state.kind;
    const hash = createHash("sha256").update(JSON.stringify([kind, degraded])).digest("hex");
    const last = await this.deps.noticeWindow?.read().catch(() => undefined);
    // 今より先の時刻は退ける: 書き換えられた値で、劣化の知らせを黙らせられないようにするため
    if (last?.hash === hash && last.at <= this.now() && this.now() - last.at < DEGRADED_REMIND_MS) return;
    const fields = degraded.map(([id, keys]) => `- ${this.deps.labels[id]}: ${keys.join(", ")}`).join("\n");
    const minimum = "最低限の値（チーフは話す・答えるだけ、担当は道具もリポジトリも無し）";
    const text = (() => {
      switch (this.state.kind) {
        case "unreadable":
          return `agent の定義の記録が読めないので（${plainText(this.state.reason)}）、記録を上書きせず、カードも出しません。次の欄は${minimum}で動き、再開を待つ担当の run は保留します。\n${fields}\n${UNREADABLE_STEPS}`;
        case "newer":
          return `agent の定義の記録が、この banto より新しい版（${this.state.version}）のもので、次の欄を読めませんでした。読み取り専用で読み、読めない欄は${minimum}と定義の狭いほうで動きます。新しい版に戻すか、ロールバックが終わっているかを確かめてください。\n${fields}`;
        default:
          return `agent の定義の記録が壊れていたので、次の欄は${minimum}と定義の狭いほうで動き、再開を待つ担当の run は保留します。#main に出る定義のカードを許すと、記録し直して元の値で動きます。写しは state の agent-definitions-applied.json.corrupt-* にあります。直るまで、24 時間ごとに知らせます。\n${fields}`;
      }
    })();
    await this.tell("chief", text);
    try {
      await this.deps.noticeWindow?.write({ hash, at: this.now() });
    } catch (error) {
      this.deps.warn("recording when the degraded state was noticed failed; will notice again on next start", { error: errorText(error) });
    }
  }

  private async lookupChannels(): Promise<ChannelLookup | { error: string }> {
    try {
      return await withDeadline(this.deps.resolveChannels(), this.deps.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS);
    } catch (error) {
      this.deps.warn("resolving channel names failed; channel fields keep their last applied values", { error: errorText(error) });
      return { error: errorText(error) };
    }
  }

  private inspect(id: AgentId, definition: AgentDefinition, channels: LineContext["channels"]): Inspected {
    const context: LineContext = {
      toolLimit: this.deps.toolLimits[id],
      allowedOrgs: this.deps.allowedOrgs,
      agentIds: PERSONA_ROLES,
      managementChannelIds: this.deps.managementChannelIds,
      channels,
    };
    return { definition, ...inspectDefinition(definition, context) };
  }

  private observe(inspected: readonly Inspected[]): void {
    for (const { definition, fields, withinLine } of inspected) this.latest[definition.id] = { ...fields, ...withinLine };
  }

  /** 1 本ずつ動かす。記録を読んで書き戻すあいだに、ほかの変更の記録と書き込みが重ならないようにするため */
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.applying.then(run);
    this.applying = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /**
   * 記録の写しを変えて保存し、保存できたときだけ効かせる。保存できなければ効かせず、読み取り専用にして false を返す。
   * 投げずに読み取り専用にする理由: 起動の途中で投げると banto が落ち、監督役の再起動を繰り返すだけになるため
   */
  private async commit(change: (data: StoreData) => boolean | void): Promise<boolean> {
    if (this.readOnly) return false;
    const next = structuredClone(this.data);
    if (change(next) === false) return true;
    if (this.state.kind === "corrupt") next.afterCorruption = true;
    try {
      await this.deps.store.save(next);
    } catch (error) {
      this.readOnly = true;
      this.saveFailure = errorText(error);
      this.deps.warn("saving the agent definitions record failed; not applying the change and keeping the record read-only", { error: errorText(error) });
      return false;
    }
    this.data = next;
    return true;
  }

  /** 覚えた定義がある agent の、狭める欄と変わらない欄を覚え直す */
  private async applyNarrowing(inspected: readonly Inspected[]): Promise<void> {
    await this.commit((data) => {
      let changed = false;
      for (const { definition, fields } of inspected) {
        const record = data.agents[definition.id];
        if (record === undefined) continue;
        changed = remember(record, planChanges(record.fields, fields).apply, this.deps.source) || changed;
      }
      return changed;
    });
  }

  private async noticeRejections({ definition, rejected }: Inspected): Promise<void> {
    const keys = Object.keys(rejected) as FieldKey[];
    if (keys.length === 0) return;
    const id = definition.id;
    this.deps.warn("agent definition fields crossed the lines; keeping their last applied values", { id, fields: keys });
    const hash = createHash("sha256").update(JSON.stringify(keys.map((key) => [key, rejected[key]]))).digest("hex");
    if (this.data.noticed[id] === hash) return;
    const text = [
      `${this.label(definition)}の定義のうち、基盤が守る線を越える欄を断りました。断った欄は、最後に効いた値のまま動きます（出どころ: ${this.deps.source}）。`,
      ...keys.map((key) => `- ${key}: ${plainText(rejected[key] ?? "")}`),
    ].join("\n");
    try {
      await this.deps.notify(id, text);
    } catch (error) {
      // 覚えない理由: 届かなかった知らせを、次に立ち上がったときにもう一度送るため
      this.deps.warn("notifying the rejected agent definition fields failed; will notify on next start", { id, error: errorText(error) });
      return;
    }
    await this.serial(() =>
      this.commit((data) => {
        data.noticed[id] = hash;
      }),
    );
  }

  /** 頼む関係のつながり。最後に効いた値と、いまの定義の値の両方をたどる（どちらかで頼めれば、頼める agent として見せる） */
  private delegationGraph(inspected: readonly Inspected[]): Record<string, readonly string[]> {
    const graph: Record<string, readonly string[]> = {};
    for (const { definition, fields } of inspected) {
      graph[definition.id] = [...new Set([...(this.data.agents[definition.id]?.fields.delegates_to ?? []), ...(fields.delegates_to ?? [])])];
    }
    return graph;
  }

  private async askToWiden({ definition, fields }: Inspected, graph: Record<string, readonly string[]>): Promise<void> {
    // 書けないあいだに尋ねない理由: 許されても記録できず、効かせられないため
    if (this.readOnly) return;
    const id = definition.id;
    const record = this.data.agents[id];
    const { ask } = planChanges(record?.fields, fields);
    if (Object.keys(ask).length === 0) return;
    const hash = fieldsHash(fields);
    const degraded = this.degradedFields(id).length > 0;
    let reask = false;
    if (this.data.denied[id] === hash) {
      // 最低限の値に倒れていて、その agent の記録が無いときだけ出し直す理由: 拒んだままだと、抜ける手段がなく最低限の値で動き続けるため。
      // 劣化していないときに拒んだ中身は、主人の答えどおり出し直さない
      const asked = this.data.askedAt?.[id];
      if (!degraded || record !== undefined || (asked !== undefined && this.now() - asked < DEGRADED_REMIND_MS)) return;
      reask = true;
    }
    let outcome: ApprovalOutcome;
    try {
      outcome = await this.deps.ask(id, this.cardInput(definition, record, ask, hash, graph, reask));
    } catch (error) {
      this.deps.warn("asking the owner about the agent definition failed; keeping the last applied values", { id, error: errorText(error) });
      return;
    }
    switch (outcome.kind) {
      case "allow": {
        const result = await this.serial(() => this.applyApproved(id, hash));
        // 出し直しを 1 本ずつの鎖の外で行う理由: 鎖の中で尋ねると、許されたときに自分の終わりを待つことになるため
        if (result.kind === "changed") await this.askToWiden(result.current, this.delegationGraph([result.current]));
        return;
      }
      case "deny": {
        const saved = await this.serial(() =>
          this.commit((data) => {
            data.denied[id] = hash;
            if (degraded) (data.askedAt ??= {})[id] = this.now();
          }),
        );
        if (!saved) await this.tell(id, `${this.label(definition)}の定義の変更を拒んだことを記録できませんでした。前の値のまま動き、次に立ち上がったときにもう一度尋ねます。`);
        return;
      }
      case "expired":
        // 出し直したカードに主人が答えなかったことも答えとして数え、出し直しを 24 時間に一度までにする。
        // 出し直しでないカードでは記録しない: askedAt は拒んだ中身の出し直しにしか効かず、壊れた記録を書き直す理由にしないため
        if (reask) await this.serial(() => this.commit((data) => void ((data.askedAt ??= {})[id] = this.now())));
        return;
      case "cancelled":
        // 覚えない。banto 自身が止まってカードが切れただけなので、次に立ち上がったときに、もう一度尋ねる
        return;
    }
  }

  /**
   * 許された中身を覚える。カードは中身（hash）に結ぶ: 定義を読み直し、チャンネルも引き当て直して、同じ中身のときだけ効かせる。
   * カードを出したあとに定義やチャンネルが変わっていたら、許しは新しい中身には及ばない
   */
  private async applyApproved(id: AgentId, hash: string): Promise<{ kind: "applied" | "failed" } | { kind: "changed"; current: Inspected }> {
    let definition: AgentDefinition;
    try {
      definition = await this.deps.reload(id);
    } catch (error) {
      this.deps.warn("reloading the agent definition after approval failed; the approval is not applied", { id, error: errorText(error) });
      // 知らせる理由: 主人は許したつもりでいるので、効いていないことを見えるようにするため。次に立ち上がったときにもう一度尋ねる
      await this.tell(id, `${this.deps.labels[id]}の定義の変更は許されましたが、定義を読み直せなかったので効かせていません（${plainText(errorText(error))}）。前の値のまま動き、次に立ち上がったときにもう一度尋ねます。`);
      return { kind: "failed" };
    }
    const lookup = await this.lookupChannels();
    // 引き当てに失敗しても、review と同じくその結果で検査して比べる理由: scope が無いなど失敗が続くときも、
    // カードと同じ中身（チャンネルの欄は断ったまま）なら、ほかの欄を効かせられるようにするため
    const current = this.inspect(id, definition, lookup);
    this.observe([current]);
    if (fieldsHash(current.fields) !== hash && typeof lookup !== "function") {
      // 中身が変わったと扱わない理由: 引き当てに失敗しただけで、定義が変わったと主人に伝えないため
      await this.tell(id, `${this.label(definition)}の定義の変更は許されましたが、チャンネルを引き当てられず（${plainText(lookup.error)}）、効かせていません。前の値のまま動き、次に立ち上がったときにもう一度尋ねます。`);
      return { kind: "failed" };
    }
    if (fieldsHash(current.fields) !== hash) {
      this.deps.warn("agent definition changed after the owner was asked; the approval does not cover the new content", { id });
      await this.tell(id, `${this.label(current.definition)}の定義が、カードを出したあとに変わっていたので（チャンネルの引き当ての結果が変わった場合を含む）、許しは新しい中身には及ばず、効かせていません。広げる変更が残っていれば、新しい中身でカードを出し直します。`);
      return { kind: "changed", current };
    }
    const saved = await this.commit((data) => {
      remember((data.agents[id] ??= { fields: {}, sources: {} }), current.fields, this.deps.source);
      delete data.denied[id];
    });
    if (!saved) {
      await this.tell(id, `${this.label(current.definition)}の定義の変更は許されましたが、記録できず、効かせていません（${plainText(this.saveFailure ?? "記録が読み取り専用です")}）。前の値のまま動きます。`);
      return { kind: "failed" };
    }
    // 投げても applied を返す理由: 記録はもう効いていて、立ち上げ直しなどの後始末の失敗で、許しの記録の鎖を止めないため
    try {
      await this.deps.onApplied?.(id);
    } catch (error) {
      this.deps.warn("handling the applied agent definition failed", { id, error: errorText(error) });
    }
    return { kind: "applied" };
  }

  private async tell(id: AgentId, text: string): Promise<void> {
    try {
      await this.deps.notify(id, text);
    } catch (error) {
      this.deps.warn("notifying about the agent definitions failed", { id, error: errorText(error) });
    }
  }

  private cardInput(
    definition: AgentDefinition,
    record: AgentRecord | undefined,
    ask: PermissionFields,
    hash: string,
    graph: Record<string, readonly string[]>,
    reask = false,
  ): Record<string, unknown> {
    const keys = FIELD_KEYS.filter((key) => ask[key] !== undefined);
    // 覚えた値の無い効く欄は、今実際に動いている値を出す理由: 「覚えた値なし」では、段 1 の値から変えるように見えるため
    const running = this.effective(definition.id);
    const runningValue = (key: FieldKey): FieldValues[FieldKey] | undefined =>
      key === "tools.banto" ? running.tools.banto : key === "tools.disallow" ? running.tools.disallow : key === "repos" ? running.repos : undefined;
    const changes = Object.fromEntries(keys.map((key) => [key, { before: showValue(record?.fields[key] ?? runningValue(key)), after: showValue(ask[key]) }]));
    const delegators = reachableDelegators(definition.id, graph).map((other) => {
      const lacks = keys.flatMap((key) => lacking(key, ask[key], this.data.agents[other as AgentId]?.fields[key]));
      const label = this.deps.labels[other as AgentId] ?? other;
      return lacks.length === 0 ? label : `${label}（持っていない: ${lacks.join("、")}）`;
    });
    const notYet = keys.filter((key) => NOT_YET_EFFECTIVE.includes(key));
    const note = reask
      ? "以前拒んだ中身ですが、記録が壊れたあと最低限の値で動いているので、24 時間ごとにもう一度尋ねます。拒むと、最低限の値のまま動きます。狭い値で許したいときは、先に agent.md を狭めてください。狭める変更はカードなしで効きます"
      : record !== undefined
        ? undefined
        : this.degradedFields(definition.id).length > 0
          ? "記録が壊れていたので、すべての欄を尋ねます。before は今実際に動いている値です"
          : "最後に効いた定義を覚えていないので、すべての欄を尋ねます。before は今実際に動いている値です";
    return {
      agent: this.label(definition),
      source: this.deps.source,
      content: hash.slice(0, 12),
      ...(note === undefined ? {} : { note }),
      changes,
      delegators: delegators.length === 0 ? "（ほかに頼める agent はいません）" : delegators,
      ...(notYet.length === 0 ? {} : { not_effective_yet: notYet }),
      apply:
        "許可すると、定義がこの中身のときだけ変わる欄を効かせます。not_effective_yet の欄は、覚えるだけでまだ振る舞いに効きません。" +
        "チーフの道具が変わるときは、デプロイ中でなければ banto を立ち上げ直して効かせます",
    };
  }

  private label(definition: AgentDefinition): string {
    return `${this.deps.labels[definition.id]}（${plainText(definition.persona.name).slice(0, MAX_NAME_IN_TEXT)}）`;
  }
}

/** 欄の値を記録に写す。写した欄があれば true */
function remember(record: AgentRecord, fields: PermissionFields, source: string): boolean {
  let changed = false;
  for (const key of FIELD_KEYS) {
    const value = fields[key];
    if (value === undefined || JSON.stringify(record.fields[key]) === JSON.stringify(value)) continue;
    (record.fields as Record<string, unknown>)[key] = value;
    record.sources[key] = source;
    changed = true;
  }
  return changed;
}

function saveFailureText(reason: string): string {
  return `agent の定義の記録を保存できなかったので（${plainText(reason)}）、記録を読み取り専用にしました。保存できなかった変更は効かせていません。定義の変更のカードは、記録を直して banto を立ち上げ直すまで出しません。`;
}

// 締め切りの既定。Slack の呼び出しそのものも、引き当て専用の client の timeout とリトライの回数で止まる
const DEFAULT_RESOLVE_TIMEOUT_MS = 60_000;
const MAX_NAME_IN_TEXT = 80;

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${Math.round(ms / 1000)} 秒で終わりませんでした`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** 頼める agent が持っていない、広げる値。頼めば、その agent もこの権限を使えるようになるので目立たせる */
function lacking(key: FieldKey, after: unknown, theirs: unknown): string[] {
  if (after === undefined) return [];
  if (key === "checkin") return after === true && theirs !== true ? ["checkin"] : [];
  if (key === "tools.disallow" || key === "questions_to") return [];
  const have = Array.isArray(theirs) ? theirs : [];
  const missing = (after as readonly (string | ChannelRef)[]).filter((item) =>
    typeof item === "string"
      ? key === "repos" || key === "merge_repos"
        ? !have.includes("*") && !have.includes(item) && !have.includes(`${item.split("/")[0]}/*`)
        : !have.includes(item)
      : !have.some((own: ChannelRef) => own.id === item.id),
  );
  return missing.length === 0 ? [] : [`${key}: ${missing.map((item) => (typeof item === "string" ? item : `${item.name} (${item.id})`)).join(", ")}`];
}

function showValue(value: FieldValues[FieldKey] | undefined): string {
  if (value === undefined) return "（覚えた値なし）";
  if (typeof value === "boolean" || typeof value === "string") return String(value);
  if (value.length === 0) return "（なし）";
  return (value as readonly (string | ChannelRef)[]).map((item) => (typeof item === "string" ? item : `${item.name} (${item.id})`)).join(", ");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
