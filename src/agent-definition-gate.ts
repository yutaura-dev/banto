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
};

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
  | { kind: "newer"; data: StoreData; version: number }
  | { kind: "corrupt"; data: StoreData; reason: string }
  | { kind: "unreadable"; data: StoreData; reason: string };

export type StoreOptions = { retryDelayMs?: number; now?: () => Date };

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

  private async read(): Promise<StoreState> {
    const marker = await this.readText(this.markerPath);
    if (marker.kind === "error") return this.unreadable(`書いた印を読めません（${marker.error}）`);
    this.markerWritten = marker.kind === "text";
    const record = await this.readText(this.path);
    if (record.kind === "error") return this.unreadable(record.error);
    if (record.kind === "missing") return this.markerWritten ? this.corrupt("一度書いた印があるのに、記録がありません") : { kind: "fresh", data: emptyData() };
    let parsed: { version: number; data: StoreData };
    try {
      parsed = parseStore(JSON.parse(record.text));
    } catch (error) {
      return this.corrupt(errorText(error), record.text);
    }
    return parsed.version > STORE_VERSION ? { kind: "newer", data: parsed.data, version: parsed.version } : { kind: "ok", data: parsed.data };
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
 * 新しい版は、知らない形の欄だけを落として読む（落とした欄は、初回と同じく段 1 の値と定義の狭いほうで動く）
 */
function parseStore(value: unknown): { version: number; data: StoreData } {
  if (!isObject(value)) throw new Error("記録が key: value の形ではありません");
  const { version, agents, denied, noticed, afterCorruption } = value;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw new Error("記録の版がありません");
  const lenient = version > STORE_VERSION;
  const fail = (message: string): void => {
    if (!lenient) throw new Error(message);
  };
  if (!isObject(agents) || !isObject(denied) || !isObject(noticed)) fail("記録の agents・denied・noticed の形が誤っています");
  const data = emptyData();
  if (afterCorruption === true) data.afterCorruption = true;
  else if (afterCorruption !== undefined) fail("afterCorruption の形が誤っています");
  for (const id of PERSONA_ROLES) {
    const agent = isObject(agents) ? agents[id] : undefined;
    if (agent !== undefined) {
      if (!isObject(agent) || !isObject(agent.fields)) {
        fail(`${id} の記録の形が誤っています`);
      } else {
        const fields: Record<string, unknown> = {};
        const sources: Record<string, string> = {};
        for (const key of FIELD_KEYS) {
          const field = agent.fields[key];
          if (field !== undefined) {
            if (validField(key, field)) fields[key] = field;
            else fail(`${id} の ${key} の形が誤っています`);
          }
          const source = isObject(agent.sources) ? agent.sources[key] : undefined;
          if (typeof source === "string") sources[key] = source;
        }
        data.agents[id] = { fields: fields as PermissionFields, sources };
      }
    }
    const deniedHash = isObject(denied) ? denied[id] : undefined;
    if (typeof deniedHash === "string") data.denied[id] = deniedHash;
    else if (deniedHash !== undefined) fail(`${id} の denied の形が誤っています`);
    const noticedHash = isObject(noticed) ? noticed[id] : undefined;
    if (typeof noticedHash === "string") data.noticed[id] = noticedHash;
    else if (noticedHash !== undefined) fail(`${id} の noticed の形が誤っています`);
  }
  return { version, data };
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
};

type Inspected = { definition: AgentDefinition; fields: PermissionFields; rejected: Rejections };

/**
 * 定義の権限の欄を、最後に効いた定義と比べて効かせる（ADR-0037 段 2「定義を変える道」）。
 * - 線を越える欄は断り、最後に効いた値のまま動いて #main に知らせる
 * - 狭める欄と変わらない欄は、カードなしで効かせる
 * - 広げる欄は、主人がカードで許すまで、最後に効いた値（一度も許されていなければ baseline）のまま動く。どちらの場合も、いまの定義の値より広くはしない
 */
export class DefinitionGate {
  private applying: Promise<void> = Promise.resolve();
  /** いま読み込んでいる定義の、線を越えなかった欄。効く値をこれより広くしないために使う */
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
    const fallback = this.degraded() ? this.deps.minimum[id] : this.deps.baseline[id];
    const banto = fields?.["tools.banto"] ?? fallback.tools.banto;
    const disallow = fields?.["tools.disallow"] ?? fallback.tools.disallow;
    const repos = fields?.repos ?? fallback.repos;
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
   * repos が記録の壊れ・読めなさで最低限の値に落ちているか。落ちているあいだは、断った run を消さずに保留するため
   * （一時的に壊れただけで、走っていた仕事を失わないように）
   */
  reposUncertain(id: AgentId): boolean {
    return this.degraded() && this.data.agents[id]?.fields.repos === undefined;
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

  private degraded(): boolean {
    return this.state.kind === "corrupt" || this.state.kind === "unreadable" || this.data.afterCorruption === true;
  }

  /** 記録が壊れた・読めない・新しい版のときに #main に知らせる。立ち上がるたびに知らせる（直すまで、毎回見えるようにするため） */
  private async noticeState(): Promise<void> {
    switch (this.state.kind) {
      case "corrupt":
        return this.tell(
          "chief",
          `agent の定義の記録が壊れていました（${plainText(this.state.reason)}）。記録の無い欄は最低限の値（チーフは話す・答えるだけ、担当は道具もリポジトリも無し）と定義の狭いほうで動き、再開を待つ担当の run は保留します。カードで許すと記録し直します。写しは state の agent-definitions-applied.json.corrupt-* にあります。直すまで、立ち上がるたびに知らせます。`,
        );
      case "unreadable":
        return this.tell(
          "chief",
          `agent の定義の記録が読めないので（${plainText(this.state.reason)}）、記録を上書きせず、最低限の値（チーフは話す・答えるだけ、担当は道具もリポジトリも無し）で動きます。カードも出さず、再開を待つ担当の run は保留します。記録を直して banto を立ち上げ直してください。直すまで、立ち上がるたびに知らせます。`,
        );
      case "newer":
        return this.tell(
          "chief",
          `agent の定義の記録が、この banto より新しい版（${this.state.version}）のものなので、読み取り専用で読みます。読めない欄は段 1 の値と定義の狭いほうで動き、定義の変更のカードは出しません。`,
        );
      default:
        return;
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
    for (const { definition, fields } of inspected) this.latest[definition.id] = fields;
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
    if (this.data.denied[id] === hash) return;
    let outcome: ApprovalOutcome;
    try {
      outcome = await this.deps.ask(id, this.cardInput(definition, record, ask, hash, graph));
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
          }),
        );
        if (!saved) await this.tell(id, `${this.label(definition)}の定義の変更を拒んだことを記録できませんでした。前の値のまま動き、次に立ち上がったときにもう一度尋ねます。`);
        return;
      }
      case "expired":
      case "cancelled":
        // 覚えない。次に立ち上がったときに、もう一度尋ねる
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
    await this.deps.onApplied?.(id);
    return { kind: "applied" };
  }

  private async tell(id: AgentId, text: string): Promise<void> {
    try {
      await this.deps.notify(id, text);
    } catch (error) {
      this.deps.warn("notifying about the agent definitions failed", { id, error: errorText(error) });
    }
  }

  private cardInput(definition: AgentDefinition, record: AgentRecord | undefined, ask: PermissionFields, hash: string, graph: Record<string, readonly string[]>): Record<string, unknown> {
    const keys = FIELD_KEYS.filter((key) => ask[key] !== undefined);
    const changes = Object.fromEntries(keys.map((key) => [key, { before: showValue(record?.fields[key]), after: showValue(ask[key]) }]));
    const delegators = reachableDelegators(definition.id, graph).map((other) => {
      const lacks = keys.flatMap((key) => lacking(key, ask[key], this.data.agents[other as AgentId]?.fields[key]));
      const label = this.deps.labels[other as AgentId] ?? other;
      return lacks.length === 0 ? label : `${label}（持っていない: ${lacks.join("、")}）`;
    });
    const notYet = keys.filter((key) => NOT_YET_EFFECTIVE.includes(key));
    const note = record !== undefined ? undefined : this.degraded() ? "記録が壊れていたので、すべての欄を尋ねます" : "最後に効いた定義を覚えていないので、すべての欄を尋ねます";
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
