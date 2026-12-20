import { createHash } from "node:crypto";
import type { AgentDefinition } from "./agent-definition";

/**
 * agent の定義の権限の欄を、基盤が守る線で検査し、最後に効いた定義と比べる（ADR-0037 段 2「定義を変える道」）。
 * ここは I/O を持たない。覚え方とカードは src/agent-definition-gate.ts が持つ
 */

/** 権限の欄。tools と channels は、広げる・狭めるの向きが欄の中で分かれるので、二つずつに分けて比べる */
export const FIELD_KEYS = ["tools.banto", "tools.disallow", "channels.listen", "channels.post", "checkin", "repos", "merge_repos", "delegates_to", "questions_to", "skills"] as const;
export type FieldKey = (typeof FIELD_KEYS)[number];

/** 引き当てたチャンネル。効いている定義は ID で覚え、名前があとで変わっても許した ID のほかへは広げない */
export type ChannelRef = { name: string; id: string };

export type FieldValues = {
  "tools.banto": readonly string[];
  "tools.disallow": readonly string[];
  "channels.listen": readonly ChannelRef[];
  "channels.post": readonly ChannelRef[];
  checkin: boolean;
  repos: readonly string[];
  merge_repos: readonly string[];
  delegates_to: readonly string[];
  questions_to: string;
  skills: readonly string[];
};

export type PermissionFields = Partial<FieldValues>;

export type Rejections = Partial<Record<FieldKey, string>>;

/** 断ったかどうかにかかわらず、線の内側に収まる値だけを残した欄。効く値を、定義で狭めた値より広くしないために使う */
export type WithinLine = Pick<FieldValues, "tools.banto" | "repos">;

export type ChannelResolution = { kind: "found"; id: string } | { kind: "not-member"; id: string } | { kind: "missing" };
/** # を外したチャンネル名から、引き当てた結果を返す */
export type ChannelLookup = (name: string) => ChannelResolution;

export type LineContext = {
  /** この agent に持たせてよい基盤の道具（コードが組み立てられる道具） */
  toolLimit: readonly string[];
  /** env の BANTO_WORKER_ALLOWED_ORGS。小文字 */
  allowedOrgs: ReadonlySet<string>;
  agentIds: readonly string[];
  /** 管理用の app が出るチャンネルの ID。agent の定義からは選べない */
  managementChannelIds: ReadonlySet<string>;
  /** undefined はまだ引かない（Slack につながる前）。error は引けなかった */
  channels: ChannelLookup | { error: string } | undefined;
};

const QUESTION_TARGETS = ["requester", "owner"];

/**
 * 定義の権限の欄を、基盤が守る線で検査する。線を越える欄は fields に入れず、rejected に理由を入れる。
 * 欄ごとに断る理由: 断った欄だけを最後に効いた値のまま動かし、ほかの欄の変更まで止めないため
 */
export function inspectDefinition(definition: AgentDefinition, context: LineContext): { fields: PermissionFields; rejected: Rejections; withinLine: WithinLine } {
  const fields: PermissionFields = {};
  const rejected: Rejections = {};
  const withinLine: WithinLine = {
    "tools.banto": definition.tools.banto.filter((name) => context.toolLimit.includes(name)),
    repos: definition.repos.filter((pattern) => withinAllowedOrgs(pattern, context.allowedOrgs)),
  };

  const overLimit = definition.tools.banto.filter((name) => !context.toolLimit.includes(name));
  if (overLimit.length > 0) rejected["tools.banto"] = `この agent が持てない基盤の道具があります: ${overLimit.join(", ")}`;
  else fields["tools.banto"] = [...definition.tools.banto];
  fields["tools.disallow"] = [...definition.tools.disallow];

  if (context.channels !== undefined) {
    for (const [key, names] of [
      ["channels.listen", definition.channels.listen],
      ["channels.post", definition.channels.post],
    ] as const) {
      const resolved = resolveChannels(names, context.channels, context.managementChannelIds);
      if (typeof resolved === "string") rejected[key] = resolved;
      else fields[key] = resolved;
    }
  }

  fields.checkin = definition.checkin;

  const wider = definition.repos.filter((pattern) => !withinAllowedOrgs(pattern, context.allowedOrgs));
  if (wider.length > 0) rejected.repos = `env の許可リスト（BANTO_WORKER_ALLOWED_ORGS）より広いリポジトリがあります: ${wider.join(", ")}`;
  else fields.repos = [...definition.repos];

  fields.merge_repos = [...definition.mergeRepos];

  const strangers = definition.delegatesTo.filter((id) => id === definition.id || !context.agentIds.includes(id));
  if (strangers.length > 0) rejected.delegates_to = `頼めない相手があります（知らない agent か自分自身）: ${strangers.join(", ")}`;
  else fields.delegates_to = [...definition.delegatesTo];

  const target = definition.questionsTo;
  if (QUESTION_TARGETS.includes(target) || (target !== definition.id && context.agentIds.includes(target))) fields.questions_to = target;
  else rejected.questions_to = `相談の返し先にできない相手です: ${target}`;

  fields.skills = [...definition.skills];
  return { fields, rejected, withinLine };
}

function resolveChannels(names: readonly string[], channels: ChannelLookup | { error: string }, management: ReadonlySet<string>): ChannelRef[] | string {
  if (typeof channels !== "function") return `チャンネル名を引き当てられませんでした（${channels.error}）`;
  const refs: ChannelRef[] = [];
  const problems: string[] = [];
  for (const name of names) {
    const resolution = channels(name.slice(1));
    if (resolution.kind === "missing") problems.push(`${name} が見つかりません`);
    else if (resolution.kind === "not-member") problems.push(`${name} に app が入っていません`);
    else if (management.has(resolution.id)) problems.push(`${name} は管理用の app のチャンネルです`);
    else refs.push({ name, id: resolution.id });
  }
  return problems.length > 0 ? problems.join("、") : refs;
}

function withinAllowedOrgs(pattern: string, allowedOrgs: ReadonlySet<string>): boolean {
  if (pattern === "*") return true;
  const [org = ""] = pattern.split("/");
  return /^[^/]+\/[^/]+$/.test(pattern) && allowedOrgs.has(org.toLowerCase());
}

/** repos の並びが、そのリポジトリを指すか。* は env の許可リストのまま、org/* はその org のすべて */
export function repoAllowed(patterns: readonly string[], org: string, repo: string): boolean {
  const full = `${org}/${repo}`.toLowerCase();
  return patterns.some((pattern) => {
    const lower = pattern.toLowerCase();
    return lower === "*" || lower === full || lower === `${org.toLowerCase()}/*`;
  });
}

function covered(pattern: string, by: readonly string[]): boolean {
  if (pattern === "*") return by.includes("*");
  const [org = "", repo = ""] = pattern.split("/");
  return repo === "*" ? by.some((item) => item === "*" || item.toLowerCase() === pattern.toLowerCase()) : repoAllowed(by, org, repo);
}

/** 両方の repos がともに許すリポジトリだけを許す形（片方が他方に含まれるパターンだけを残す） */
export function narrowerRepos(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a.filter((pattern) => covered(pattern, b)), ...b.filter((pattern) => covered(pattern, a))])];
}

/**
 * 欄が、前の値（最後に効いた定義）から権限を広げる変更か。前の値が無い欄は、どれも広げる変更とする。
 * 比べる相手が無いときも、主人が一度は中身を確かめてから効かせるため（ADR-0037「比べる基準が無い・読めないとき」）
 */
export function widens<K extends FieldKey>(key: K, before: FieldValues[K] | undefined, after: FieldValues[K]): boolean {
  if (before === undefined) return true;
  switch (key) {
    case "tools.banto":
    case "delegates_to":
    case "skills":
      return (after as readonly string[]).some((item) => !(before as readonly string[]).includes(item));
    case "tools.disallow":
      return (before as readonly string[]).some((item) => !(after as readonly string[]).includes(item));
    case "channels.listen":
    case "channels.post": {
      const ids = new Set((before as readonly ChannelRef[]).map((channel) => channel.id));
      return (after as readonly ChannelRef[]).some((channel) => !ids.has(channel.id));
    }
    case "checkin":
      return before === false && after === true;
    case "repos":
    case "merge_repos":
      return (after as readonly string[]).some((pattern) => !covered(pattern, before as readonly string[]));
    case "questions_to":
      return before !== after;
    default:
      return true;
  }
}

/**
 * 最後に効いた定義と比べ、すぐ効かせる欄（狭める・変わらない）と、主人に尋ねる欄（広げる）に分ける。
 * record が無ければ、すべての欄を尋ねる
 */
export function planChanges(record: PermissionFields | undefined, candidate: PermissionFields): { apply: PermissionFields; ask: PermissionFields } {
  const apply: Record<string, unknown> = {};
  const ask: Record<string, unknown> = {};
  for (const key of FIELD_KEYS) {
    const value = candidate[key];
    if (value === undefined) continue;
    const before = record?.[key];
    if (record === undefined || widens(key, before as never, value as never)) ask[key] = value;
    else apply[key] = value;
  }
  return { apply: apply as PermissionFields, ask: ask as PermissionFields };
}

/** id の agent に、頼みをたどって届く agent（直接・間接に頼める agent）。循環しても止まり、自分は入れない */
export function reachableDelegators(id: string, graph: Readonly<Record<string, readonly string[]>>): string[] {
  const found = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    const target = queue.shift() as string;
    for (const [from, to] of Object.entries(graph)) {
      if (from === id || found.has(from) || !to.includes(target)) continue;
      found.add(from);
      queue.push(from);
    }
  }
  return [...found];
}

/** カードを結ぶ中身の hash。欄の並びを決めて JSON にする */
export function fieldsHash(fields: PermissionFields): string {
  return createHash("sha256")
    .update(JSON.stringify(FIELD_KEYS.map((key) => [key, fields[key] ?? null])))
    .digest("hex");
}
