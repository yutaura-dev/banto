import { copyFile, readFile, rename, writeFile } from "node:fs/promises";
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
import { basename } from "node:path";
import { BANTO_TOOL_LIMITS } from "./banto-tools";
import { PERSONA_ROLES } from "./persona";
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
  chief: { tools: { banto: BANTO_TOOL_LIMITS.chief, disallow: [] }, repos: [] },
  developer: { tools: { banto: BANTO_TOOL_LIMITS.developer, disallow: [] }, repos: ["*"] },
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
};

function emptyData(): StoreData {
  return { agents: {}, denied: {}, noticed: {} };
}

/**
 * 最後に効いた定義を覚えるファイル（state の直下の agent-definitions-applied.json）。
 * state の直下に置く理由: チーフも担当も書けない場所なので、定義を書き換えた側が、比べる基準まで合わせられないようにするため（ADR-0037）
 */
export class AppliedDefinitionStore {
  private data: Promise<StoreData> | undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly warn: (message: string, fields?: Record<string, unknown>) => void,
  ) {}

  load(): Promise<StoreData> {
    this.data ??= readFile(this.path, "utf8")
      .then((text) => parseStore(JSON.parse(text)))
      .catch(async (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyData();
        // 空として扱う理由: 比べる基準が読めないときは、すべての欄を広げる変更として主人に尋ねるため（ADR-0037）。
        // 写しを残す理由: 次に書き戻すときに上書きされ、壊れた中身を確かめられなくなるため
        this.warn("agent definitions record is unreadable; asking the owner about every field", { path: this.path, error: errorText(error) });
        await copyFile(this.path, `${this.path}.corrupt`).catch(() => {});
        return emptyData();
      });
    return this.data;
  }

  save(data: StoreData): Promise<void> {
    // 名前を決め打ちにする理由: 書き込みは 1 本ずつ並べるので重ならず、state の直下の *.json.tmp としてチーフの書き込みの deny に当たるため
    const tmp = `${this.path}.tmp`;
    this.saving = this.saving
      .then(async () => {
        await writeFile(tmp, JSON.stringify(data));
        await rename(tmp, this.path);
      })
      .catch((error: unknown) => this.warn("saving the agent definitions record failed", { path: this.path, error: errorText(error) }));
    return this.saving;
  }
}

function parseStore(value: unknown): StoreData {
  const data = emptyData();
  if (!isObject(value)) throw new Error("記録が key: value の形ではありません");
  const { agents, denied, noticed } = value;
  for (const id of PERSONA_ROLES) {
    const agent = isObject(agents) ? agents[id] : undefined;
    if (isObject(agent) && isObject(agent.fields)) {
      const fields: Record<string, unknown> = {};
      const sources: Record<string, string> = {};
      for (const key of FIELD_KEYS) {
        // 形の合わない欄は覚えていないものとする。覚えていない欄は、広げる変更として尋ね直す
        if (validField(key, agent.fields[key])) fields[key] = agent.fields[key];
        const source = isObject(agent.sources) ? agent.sources[key] : undefined;
        if (typeof source === "string") sources[key] = source;
      }
      data.agents[id] = { fields: fields as PermissionFields, sources };
    }
    const deniedHash = isObject(denied) ? denied[id] : undefined;
    if (typeof deniedHash === "string") data.denied[id] = deniedHash;
    const noticedHash = isObject(noticed) ? noticed[id] : undefined;
    if (typeof noticedHash === "string") data.noticed[id] = noticedHash;
  }
  return data;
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

  private constructor(
    private readonly deps: DefinitionGateDeps,
    private readonly data: StoreData,
  ) {}

  /**
   * 覚えた定義を読み、チャンネルのほかの欄で、狭める変更をすぐ効かせる。
   * チャンネルを除く理由: 引き当てには Slack が要り、チーフの道具は Slack につながる前にセッションへ渡すため
   */
  static async open(deps: DefinitionGateDeps): Promise<DefinitionGate> {
    const gate = new DefinitionGate(deps, await deps.store.load());
    const inspected = PERSONA_ROLES.map((id) => gate.inspect(id, deps.definitions[id], undefined));
    gate.observe(inspected);
    if (gate.applyNarrowing(inspected)) await deps.store.save(gate.data);
    return gate;
  }

  /**
   * 効く値は、覚えた値（無ければ baseline）と、いまの定義の値のうち狭いほう。
   * 狭いほうを取る理由: 記録が無い・読めない・初回のカードが通らないあいだに、定義で狭めた値より広い baseline で動かさないため
   */
  effective(id: AgentId): EffectiveFields {
    const fields = this.data.agents[id]?.fields;
    const latest = this.latest[id];
    const baseline = this.deps.baseline[id];
    const banto = fields?.["tools.banto"] ?? baseline.tools.banto;
    const disallow = fields?.["tools.disallow"] ?? baseline.tools.disallow;
    const repos = fields?.repos ?? baseline.repos;
    return {
      tools: {
        banto: latest?.["tools.banto"] === undefined ? banto : banto.filter((name) => latest["tools.banto"]?.includes(name)),
        disallow: latest?.["tools.disallow"] === undefined ? disallow : [...new Set([...disallow, ...latest["tools.disallow"]])],
      },
      repos: latest?.repos === undefined ? repos : narrowerRepos(repos, latest.repos),
    };
  }

  /** 担当に任せてよいリポジトリか（効いている repos で確かめる。env の許可リストは別に確かめる） */
  allowsRepo(id: AgentId, org: string, repo: string): boolean {
    return repoAllowed(this.effective(id).repos, org, repo);
  }

  /**
   * チャンネルも引き当てて検査し、線を越える欄を知らせ、広げる欄を主人に尋ねる。カードの答えが出るまで待つ
   */
  async review(): Promise<void> {
    const lookup = await this.lookupChannels();
    const inspected = PERSONA_ROLES.map((id) => this.inspect(id, this.deps.definitions[id], lookup));
    this.observe(inspected);
    if (this.applyNarrowing(inspected)) await this.deps.store.save(this.data);
    await Promise.all(inspected.map((item) => this.noticeRejections(item)));
    const graph = this.delegationGraph(inspected);
    await Promise.all(inspected.map((item) => this.askToWiden(item, graph)));
  }

  private async lookupChannels(): Promise<ChannelLookup | { error: string }> {
    try {
      return await this.deps.resolveChannels();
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

  /** 覚えた定義がある agent の、狭める欄と変わらない欄を覚え直す。覚え直した欄があれば true */
  private applyNarrowing(inspected: readonly Inspected[]): boolean {
    let changed = false;
    for (const { definition, fields } of inspected) {
      const record = this.data.agents[definition.id];
      if (record === undefined) continue;
      changed = this.remember(record, planChanges(record.fields, fields).apply) || changed;
    }
    return changed;
  }

  private remember(record: AgentRecord, fields: PermissionFields): boolean {
    let changed = false;
    for (const key of FIELD_KEYS) {
      const value = fields[key];
      if (value === undefined || JSON.stringify(record.fields[key]) === JSON.stringify(value)) continue;
      (record.fields as Record<string, unknown>)[key] = value;
      record.sources[key] = this.deps.source;
      changed = true;
    }
    return changed;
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
      ...keys.map((key) => `- ${key}: ${rejected[key]}`),
    ].join("\n");
    try {
      await this.deps.notify(id, text);
    } catch (error) {
      // 覚えない理由: 届かなかった知らせを、次に立ち上がったときにもう一度送るため
      this.deps.warn("notifying the rejected agent definition fields failed; will notify on next start", { id, error: errorText(error) });
      return;
    }
    this.data.noticed[id] = hash;
    await this.deps.store.save(this.data);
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
        // 1 本ずつにする理由: 読み直しと引き当ての await のあいだに、ほかの agent の許しの記録と書き込みが重ならないようにするため
        const applied = this.applying.then(() => this.applyApproved(id, hash));
        this.applying = applied.then(
          () => {},
          () => {},
        );
        const result = await applied;
        // 出し直しを 1 本ずつの鎖の外で行う理由: 鎖の中で尋ねると、許されたときに自分の終わりを待つことになるため
        if (result.kind === "changed") await this.askToWiden(result.current, this.delegationGraph([result.current]));
        return;
      }
      case "deny":
        this.data.denied[id] = hash;
        await this.deps.store.save(this.data);
        return;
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
    let current: Inspected;
    try {
      current = this.inspect(id, await this.deps.reload(id), await this.lookupChannels());
    } catch (error) {
      this.deps.warn("reloading the agent definition after approval failed; the approval is not applied", { id, error: errorText(error) });
      // 知らせる理由: 主人は許したつもりでいるので、効いていないことを見えるようにするため。次に立ち上がったときにもう一度尋ねる
      await this.tell(id, `${this.deps.labels[id]}の定義の変更は許されましたが、定義を読み直せなかったので効かせていません（${errorText(error)}）。前の値のまま動き、次に立ち上がったときにもう一度尋ねます。`);
      return { kind: "failed" };
    }
    this.observe([current]);
    if (fieldsHash(current.fields) !== hash) {
      this.deps.warn("agent definition changed after the owner was asked; the approval does not cover the new content", { id });
      await this.tell(id, `${this.label(current.definition)}の定義が、カードを出したあとに変わっていたので（チャンネルの引き当ての結果が変わった場合を含む）、許しは新しい中身には及ばず、効かせていません。広げる変更が残っていれば、新しい中身でカードを出し直します。`);
      return { kind: "changed", current };
    }
    const record = (this.data.agents[id] ??= { fields: {}, sources: {} });
    this.remember(record, current.fields);
    delete this.data.denied[id];
    await this.deps.store.save(this.data);
    await this.deps.onApplied?.(id);
    return { kind: "applied" };
  }

  private async tell(id: AgentId, text: string): Promise<void> {
    try {
      await this.deps.notify(id, text);
    } catch (error) {
      this.deps.warn("notifying about the agent definition approval failed", { id, error: errorText(error) });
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
    return {
      agent: this.label(definition),
      source: this.deps.source,
      content: hash.slice(0, 12),
      ...(record === undefined ? { note: "最後に効いた定義を覚えていないので、すべての欄を尋ねます" } : {}),
      changes,
      delegators: delegators.length === 0 ? "（ほかに頼める agent はいません）" : delegators,
      ...(notYet.length === 0 ? {} : { not_effective_yet: notYet }),
      apply: "許可すると、定義がこの中身のときだけ変わる欄を効かせます。not_effective_yet の欄は、覚えるだけでまだ振る舞いに効きません",
    };
  }

  private label(definition: AgentDefinition): string {
    return `${this.deps.labels[definition.id]}（${definition.persona.name}）`;
  }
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
