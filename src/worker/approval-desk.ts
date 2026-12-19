import { createHash } from "node:crypto";
import type { ApprovalRequest } from "./agent";
import type { RunOrigin } from "./run-journal";

/** 承認を求めた相手。手代は、決着したあとに再開する run の起点も持つ */
export type Requester = { kind: "main" } | { kind: "worker"; threadId: string; origin: RunOrigin };

export type ApprovalOutcome = { kind: "allow"; by: string } | { kind: "deny"; by: string } | { kind: "expired" };

/** 承認のカードを出した場所。立ち上がり直したあとも、この ID でカードを書き換える */
export type CardRef = { threadId: string; messageId: string };

export type PendingApproval = {
  id: string;
  requester: Requester;
  toolName: string;
  input: Record<string, unknown>;
  card?: CardRef;
  askedAt: number;
  expiresAt: number;
};

/** 主人が許可した、同じ相手・同じ道具・同じ入力の呼び出しを 1 回だけ通す許可。入力は digest でだけ持つ */
export type Grant = { id: string; requester: Requester; toolName: string; digest: string; grantedAt: number; expiresAt: number };

export type ApprovalState = { pending: PendingApproval[]; grants: Grant[] };

export type ApprovalSettlement = { id: string; requester: Requester; toolName: string; input: Record<string, unknown>; outcome: ApprovalOutcome };

export type ApprovalCards = {
  post(requester: Requester, request: ApprovalRequest): Promise<{ card: CardRef; url: string | undefined }>;
  settle(card: CardRef, request: ApprovalRequest, outcome: ApprovalOutcome): Promise<void>;
};

export type ApprovalStore = { save(state: ApprovalState): Promise<void> };

export type ApprovalLogEvent = "asked" | "settled" | "grant-used" | "grant-expired" | "refused";

export type RequestResult =
  | { kind: "granted"; id: string }
  | { kind: "asked"; id: string; url?: string }
  | { kind: "already-asked"; id: string }
  | { kind: "too-many"; limit: number }
  | { kind: "card-failed"; error: string };

export type DecideResult = "accepted" | "not-approver" | "unknown";

export type ApprovalDeskDeps = {
  /** 承認できる人。番頭や他の人が主人の代わりに承認する経路を作らないため、引数で固定する（charter） */
  approverIds: ReadonlySet<string>;
  cards: ApprovalCards;
  store: ApprovalStore;
  initial: ApprovalState;
  /** カードと許可の期限 */
  timeoutMs: number;
  /** 決着していないカードの上限。超えたらカードを出さずに断る */
  maxPending: number;
  now: () => number;
  newId: () => string;
  /** 決着（許可・拒否・期限切れ）を相手に知らせる。許可そのものは desk が持つので、知らせは結果を伝えるだけ */
  onSettled: (settlement: ApprovalSettlement) => void;
  /** 入力の本文は渡さない */
  log?: (event: ApprovalLogEvent, fields: Record<string, unknown>) => void;
  onCardError?: (error: unknown, card: CardRef) => void;
};

/**
 * 主人の承認の受付（ADR-0027）。その場では待たずにカードを出し、主人の答えはあとで onSettled で知らせる。
 * 許可は LLM の申告ではなくここが持ち、同じ相手・道具・入力の呼び出しに 1 回だけ効かせる。
 */
export class ApprovalDesk {
  private readonly pending = new Map<string, PendingApproval>();
  private grants: Grant[];
  private readonly log: (event: ApprovalLogEvent, fields: Record<string, unknown>) => void;

  constructor(private readonly deps: ApprovalDeskDeps) {
    for (const entry of deps.initial.pending) this.pending.set(entry.id, entry);
    this.grants = [...deps.initial.grants];
    this.log = deps.log ?? ((event, fields) => console.log(`approval ${event}`, fields));
  }

  async request(requester: Requester, toolName: string, input: Record<string, unknown>): Promise<RequestResult> {
    const digest = inputDigest(toolName, input);
    const key = requesterKey(requester);
    const now = this.deps.now();
    const grant = this.grants.find((g) => requesterKey(g.requester) === key && g.toolName === toolName && g.digest === digest && g.expiresAt > now);
    if (grant !== undefined) {
      // 使う前に消す理由: 同じ許可で 2 つの呼び出しが同時に通らないよう、待つ前に 1 回分を取り切るため
      this.grants = this.grants.filter((g) => g !== grant);
      this.log("grant-used", { id: grant.id, requester: key, toolName, pending: this.pending.size });
      await this.save();
      return { kind: "granted", id: grant.id };
    }
    const duplicate = [...this.pending.values()].find((p) => requesterKey(p.requester) === key && inputDigest(p.toolName, p.input) === digest);
    if (duplicate !== undefined) return { kind: "already-asked", id: duplicate.id };
    if (this.pending.size >= this.deps.maxPending) {
      this.log("refused", { requester: key, toolName, pending: this.pending.size, limit: this.deps.maxPending });
      return { kind: "too-many", limit: this.deps.maxPending };
    }
    const entry: PendingApproval = { id: this.deps.newId(), requester, toolName, input, askedAt: now, expiresAt: now + this.deps.timeoutMs };
    // カードを出す前に登録する理由: カードが届いてすぐに押されたボタンを、まだ知らない ID として捨てないため
    this.pending.set(entry.id, entry);
    try {
      const posted = await this.deps.cards.post(requester, { id: entry.id, toolName, input });
      entry.card = posted.card;
      this.log("asked", { id: entry.id, requester: key, toolName, askedAt: new Date(now).toISOString(), pending: this.pending.size });
      await this.save();
      return posted.url === undefined ? { kind: "asked", id: entry.id } : { kind: "asked", id: entry.id, url: posted.url };
    } catch (error) {
      this.pending.delete(entry.id);
      return { kind: "card-failed", error: error instanceof Error ? error.message : String(error) };
    }
  }

  async decide(id: string, userId: string, decision: "allow" | "deny"): Promise<DecideResult> {
    const entry = this.pending.get(id);
    if (entry === undefined) return "unknown";
    if (!this.deps.approverIds.has(userId)) return "not-approver";
    const now = this.deps.now();
    if (decision === "allow") {
      this.grants.push({
        id,
        requester: entry.requester,
        toolName: entry.toolName,
        digest: inputDigest(entry.toolName, entry.input),
        grantedAt: now,
        expiresAt: now + this.deps.timeoutMs,
      });
    }
    await this.settle(entry, { kind: decision, by: userId }, now);
    return "accepted";
  }

  /** 期限を過ぎたカードを expired で決着させ、期限を過ぎた許可を消す。 */
  async expire(): Promise<void> {
    const now = this.deps.now();
    const expiredGrants = this.grants.filter((g) => g.expiresAt <= now);
    if (expiredGrants.length > 0) {
      this.grants = this.grants.filter((g) => g.expiresAt > now);
      for (const g of expiredGrants) this.log("grant-expired", { id: g.id, requester: requesterKey(g.requester), toolName: g.toolName, pending: this.pending.size });
      await this.save();
    }
    for (const entry of [...this.pending.values()]) {
      if (entry.expiresAt <= now) await this.settle(entry, { kind: "expired" }, now);
    }
  }

  /** 決着していないカードの数。requester を渡すと、その相手のものだけを数える（手代は run の起点を問わずスレッドで数える）。 */
  pendingCount(requester?: Requester): number {
    if (requester === undefined) return this.pending.size;
    const key = requesterKey(requester);
    return [...this.pending.values()].filter((p) => requesterKey(p.requester) === key).length;
  }

  private async settle(entry: PendingApproval, outcome: ApprovalOutcome, now: number): Promise<void> {
    // 先に消す理由: カードの書き換えや記録を待つあいだに、二度押しや見回りで同じカードを二度決着させないため
    this.pending.delete(entry.id);
    this.log("settled", {
      id: entry.id,
      requester: requesterKey(entry.requester),
      toolName: entry.toolName,
      outcome: outcome.kind,
      askedAt: new Date(entry.askedAt).toISOString(),
      elapsedMs: now - entry.askedAt,
      pending: this.pending.size,
    });
    await this.save();
    if (entry.card !== undefined) {
      const card = entry.card;
      // 書き換えの失敗で決着を止めない理由: 判断はもう決まって記録にも残っており、カードの見た目のために知らせを止めないため
      await this.deps.cards
        .settle(card, { id: entry.id, toolName: entry.toolName, input: entry.input }, outcome)
        .catch((error: unknown) => (this.deps.onCardError ?? ((e) => console.error("settling an approval card failed", { id: entry.id, error: e })))(error, card));
    }
    this.deps.onSettled({ id: entry.id, requester: entry.requester, toolName: entry.toolName, input: entry.input, outcome });
  }

  private save(): Promise<void> {
    return this.deps.store.save({ pending: [...this.pending.values()], grants: [...this.grants] });
  }
}

export function requesterKey(requester: Requester): string {
  return requester.kind === "main" ? "main" : `worker:${requester.threadId}`;
}

/** 鍵を並べ替えた JSON。鍵の順番だけが違う入力を同じ中身として扱うため */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function inputDigest(toolName: string, input: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson({ toolName, input })).digest("hex");
}

/** 承認が要る呼び出しを、その場では断るときの文の書き出し（ADR-0027） */
export const ASKED_OWNER = "主人に承認を求めました。結果はあとで届きます。ほかにできることを先に進めてください";

/**
 * 許可が無かった呼び出しを断る文。followUp は、決着の届き方と、許可のあとにどうするか（番頭と手代で違う）。
 * 文で「待たずに先へ」を伝える理由: エージェントが答えを待とうとして sleep や同じ呼び出しを繰り返さないため
 */
export function pendingDenial(result: Exclude<RequestResult, { kind: "granted" }>, followUp: string): string {
  switch (result.kind) {
    case "asked":
      return `${ASKED_OWNER}（承認の ID: ${result.id}）。${followUp}`;
    case "already-asked":
      return `この操作と同じ中身の承認を、すでに主人に求めています（承認の ID: ${result.id}）。結果はあとで届きます。ほかにできることを先に進めてください。${followUp}`;
    case "too-many":
      return `主人の承認待ちが上限（${result.limit} 件）に達しているため、カードを出さず、この操作も行っていません。主人の答えが出て件数が減ってから、もう一度試してください`;
    case "card-failed":
      return `主人に承認のカードを出せなかったため、この操作は行っていません（${result.error}）`;
  }
}
