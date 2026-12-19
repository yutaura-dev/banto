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
  /** 許可と突き合わせる中身。入力のほか、手代はカードを出したときの作業場所の状態も含む */
  digest: string;
  card?: CardRef;
  askedAt: number;
  expiresAt: number;
};

/** 主人が許可した、同じ相手・同じ道具・同じ入力の呼び出しを 1 回だけ通す許可。入力は digest でだけ持つ */
export type Grant = { id: string; requester: Requester; toolName: string; digest: string; grantedAt: number; expiresAt: number };

/** 決着を相手に伝える知らせ。入力の本文は持たない（記録にも、知らせの文にも入れない） */
export type ApprovalSettlement = { id: string; requester: Requester; toolName: string; outcome: ApprovalOutcome };

/** outbox は、決着したがまだ相手に届け終えていない知らせ。届け終えたら消す */
export type ApprovalState = { pending: PendingApproval[]; grants: Grant[]; outbox: ApprovalSettlement[] };

export type ApprovalCards = {
  post(requester: Requester, request: ApprovalRequest): Promise<{ card: CardRef; url: string | undefined }>;
  settle(card: CardRef, request: ApprovalRequest, outcome: ApprovalOutcome): Promise<void>;
};

export type ApprovalStore = { save(state: ApprovalState): Promise<void> };

export type ApprovalLogEvent = "asked" | "settled" | "delivered" | "grant-used" | "grant-expired" | "refused";

export type RequestResult =
  | { kind: "granted"; id: string }
  | { kind: "asked"; id: string; url?: string }
  | { kind: "already-asked"; id: string }
  | { kind: "recently-denied"; id: string }
  | { kind: "too-many"; limit: number }
  | { kind: "card-failed"; error: string };

export type DecideResult = "accepted" | "expired" | "not-approver" | "unknown";

/** 決着していないカードの上限。手代はスレッドごとと手代全体で数え、番頭の分は手代とは別に持つ */
export type PendingLimits = { perWorkerThread: number; workers: number; main: number };

/** 主人が許可してから、その許可を使えるまでの長さ。カードの期限（24 時間）とは別に短くする（ADR-0027） */
export const GRANT_TTL_MS = 30 * 60 * 1000;

/** 主人が拒否したあと、同じ中身のカードを出さずに断る長さ（ADR-0027） */
export const DENY_COOLDOWN_MS = 10 * 60 * 1000;

export type ApprovalDeskDeps = {
  /** 承認できる人。番頭や他の人が主人の代わりに承認する経路を作らないため、引数で固定する（charter） */
  approverIds: ReadonlySet<string>;
  cards: ApprovalCards;
  store: ApprovalStore;
  initial: ApprovalState;
  cardTimeoutMs: number;
  /** 許可の期限。決着から測る */
  grantTtlMs: number;
  limits: PendingLimits;
  denyCooldownMs: number;
  now: () => number;
  newId: () => string;
  /**
   * 決着（許可・拒否・期限切れ）を相手に届ける。届け終えたら true、まだ届けられなければ false を返す（outbox に残して、立ち上がり直したあとに届け直す）。
   * 許可そのものは desk が持つので、知らせは結果を伝えるだけ。二重に届いても許可は 1 回しか効かない
   */
  onSettled: (settlement: ApprovalSettlement) => Promise<boolean>;
  /** 入力の本文は渡さない */
  log?: (event: ApprovalLogEvent, fields: Record<string, unknown>) => void;
  onCardError?: (error: unknown, card: CardRef) => void;
  /** 記録の保存に失敗したときの知らせ。決着と知らせは止めない */
  onStoreError?: (error: unknown) => void;
};

/**
 * 主人の承認の受付（ADR-0027）。その場では待たずにカードを出し、主人の答えはあとで onSettled で知らせる。
 * 許可は LLM の申告ではなくここが持ち、同じ相手・道具・入力の呼び出しに 1 回だけ効かせる。
 */
export class ApprovalDesk {
  private readonly pending = new Map<string, PendingApproval>();
  private grants: Grant[];
  private outbox: ApprovalSettlement[];
  // 記録に残さない理由: 拒否の直後の申請を断るのは、同じカードで主人の通知が埋まるのを防ぐためだけで、再起動で忘れても安全側に倒れる（カードが出るだけ）
  private readonly recentDenials = new Map<string, { id: string; deniedAt: number }>();
  private expiring: Promise<void> | undefined;
  private readonly log: (event: ApprovalLogEvent, fields: Record<string, unknown>) => void;

  constructor(private readonly deps: ApprovalDeskDeps) {
    for (const entry of deps.initial.pending) this.pending.set(entry.id, entry);
    this.grants = [...deps.initial.grants];
    this.outbox = [...deps.initial.outbox];
    this.log = deps.log ?? ((event, fields) => console.log(`approval ${event}`, fields));
  }

  /** context は、入力のほかに許可と突き合わせるもの（手代の作業場所の状態など）。カードを出したときと違えば許可は効かない */
  async request(requester: Requester, toolName: string, input: Record<string, unknown>, context?: string): Promise<RequestResult> {
    const digest = inputDigest(toolName, input, context);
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
    const duplicate = [...this.pending.values()].find((p) => requesterKey(p.requester) === key && p.digest === digest);
    if (duplicate !== undefined) return { kind: "already-asked", id: duplicate.id };
    const denial = this.recentDenials.get(`${key}|${digest}`);
    if (denial !== undefined && now - denial.deniedAt < this.deps.denyCooldownMs) return { kind: "recently-denied", id: denial.id };
    const limit = this.limitFor(requester);
    if (limit !== undefined) {
      this.log("refused", { requester: key, toolName, pending: this.pending.size, limit });
      return { kind: "too-many", limit };
    }
    const entry: PendingApproval = { id: this.deps.newId(), requester, toolName, input, digest, askedAt: now, expiresAt: now + this.deps.cardTimeoutMs };
    // カードを出す前に登録する理由: カードが届いてすぐに押されたボタンを、まだ知らない ID として捨てないため
    this.pending.set(entry.id, entry);
    let posted: { card: CardRef; url: string | undefined };
    try {
      posted = await this.deps.cards.post(requester, { id: entry.id, toolName, input });
    } catch (error) {
      this.pending.delete(entry.id);
      // 保存し直す理由: カードを出しているあいだに別の保存が、カードの無いこの承認待ちを書いているかもしれないため
      await this.save();
      return { kind: "card-failed", error: error instanceof Error ? error.message : String(error) };
    }
    entry.card = posted.card;
    this.log("asked", { id: entry.id, requester: key, toolName, askedAt: new Date(now).toISOString(), pending: this.pending.size });
    await this.save();
    return posted.url === undefined ? { kind: "asked", id: entry.id } : { kind: "asked", id: entry.id, url: posted.url };
  }

  async decide(id: string, userId: string, decision: "allow" | "deny"): Promise<DecideResult> {
    const entry = this.pending.get(id);
    if (entry === undefined) return "unknown";
    if (!this.deps.approverIds.has(userId)) return "not-approver";
    const now = this.deps.now();
    // 期限を過ぎたものを許可にしない理由: 見回りより先にボタンが届くと、主人が見た時点より古い判断で許可が出てしまうため
    if (entry.expiresAt <= now) {
      await this.settle(entry, { kind: "expired" }, now);
      return "expired";
    }
    if (decision === "allow") {
      this.grants.push({ id, requester: entry.requester, toolName: entry.toolName, digest: entry.digest, grantedAt: now, expiresAt: now + this.deps.grantTtlMs });
    } else {
      this.recentDenials.set(`${requesterKey(entry.requester)}|${entry.digest}`, { id, deniedAt: now });
    }
    await this.settle(entry, { kind: decision, by: userId }, now);
    return "accepted";
  }

  /** 期限を過ぎたカードを expired で決着させ、期限を過ぎた許可を消す。見回りが重なったら、動いている見回りを待つ */
  expire(): Promise<void> {
    this.expiring ??= this.sweep().finally(() => (this.expiring = undefined));
    return this.expiring;
  }

  /** 届け終えていない決着を届け直す。立ち上がったときに 1 回呼ぶ */
  async redeliver(): Promise<void> {
    await Promise.all([...this.outbox].map((settlement) => this.deliver(settlement)));
  }

  /** 決着していないカードの数。requester を渡すと、その相手のものだけを数える（手代は run の起点を問わずスレッドで数える）。 */
  pendingCount(requester?: Requester): number {
    if (requester === undefined) return this.pending.size;
    const key = requesterKey(requester);
    return [...this.pending.values()].filter((p) => requesterKey(p.requester) === key).length;
  }

  /** 使われていない許可の数（期限を過ぎたものは数えない） */
  grantCount(requester: Requester): number {
    const key = requesterKey(requester);
    const now = this.deps.now();
    return this.grants.filter((g) => requesterKey(g.requester) === key && g.expiresAt > now).length;
  }

  private limitFor(requester: Requester): number | undefined {
    const { limits } = this.deps;
    if (requester.kind === "main") return this.pendingCount(requester) >= limits.main ? limits.main : undefined;
    if (this.pendingCount(requester) >= limits.perWorkerThread) return limits.perWorkerThread;
    const workers = [...this.pending.values()].filter((p) => p.requester.kind === "worker").length;
    return workers >= limits.workers ? limits.workers : undefined;
  }

  private async sweep(): Promise<void> {
    const now = this.deps.now();
    for (const [key, denial] of this.recentDenials) if (now - denial.deniedAt >= this.deps.denyCooldownMs) this.recentDenials.delete(key);
    const expiredGrants = this.grants.filter((g) => g.expiresAt <= now);
    if (expiredGrants.length > 0) {
      this.grants = this.grants.filter((g) => g.expiresAt > now);
      for (const g of expiredGrants) this.log("grant-expired", { id: g.id, requester: requesterKey(g.requester), toolName: g.toolName, pending: this.pending.size });
      await this.save();
    }
    for (const entry of [...this.pending.values()]) {
      // 残っているかを確かめる理由: ループの途中で待つあいだに、ボタンで決着したカードをもう一度 expired で決着させないため
      if (this.pending.get(entry.id) !== entry || entry.expiresAt > now) continue;
      // 1 件ずつ受け止める理由: 1 件の失敗で、残りの期限切れのカードを決着させないまま止めないため
      await this.settle(entry, { kind: "expired" }, now).catch((error: unknown) => console.error("expiring an approval failed", { id: entry.id, error }));
    }
  }

  private async settle(entry: PendingApproval, outcome: ApprovalOutcome, now: number): Promise<void> {
    // 先に消す理由: カードの書き換えや記録を待つあいだに、二度押しや見回りで同じカードを二度決着させないため
    this.pending.delete(entry.id);
    const settlement: ApprovalSettlement = { id: entry.id, requester: entry.requester, toolName: entry.toolName, outcome };
    // 知らせを outbox に入れてから保存する理由: 決着を保存したあとで知らせる前に落ちても、立ち上がり直したあとに届け直すため
    this.outbox.push(settlement);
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
    // 届け終わるのを待たない理由: 手代への知らせは、再開した run が終わるまでかかるため。ボタンの応答や見回りをそのあいだ止めない
    void this.deliver(settlement);
  }

  private async deliver(settlement: ApprovalSettlement): Promise<void> {
    let delivered: boolean;
    try {
      delivered = await this.deps.onSettled(settlement);
    } catch (error) {
      // 投げたものを outbox から消す理由: 届け先が壊れて投げる知らせを、立ち上がるたびに繰り返し届け直さないため
      console.error("delivering an approval settlement failed", { id: settlement.id, error });
      delivered = true;
    }
    if (!delivered) return;
    this.outbox = this.outbox.filter((s) => s !== settlement);
    this.log("delivered", { id: settlement.id, requester: requesterKey(settlement.requester), toolName: settlement.toolName });
    await this.save();
  }

  /** 失敗しても投げない。保存の失敗で、決着の知らせやカードの書き換えを止めないため */
  private async save(): Promise<void> {
    try {
      await this.deps.store.save({ pending: [...this.pending.values()], grants: [...this.grants], outbox: [...this.outbox] });
    } catch (error) {
      (this.deps.onStoreError ?? ((e) => console.error("saving approvals failed", { error: e })))(error);
    }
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

// 実行に関係しない項目。digest から外す理由: 説明の書き方が変わるたびに同じコマンドで新しいカードが出て、主人の判断が増えるため
const IGNORED_INPUT_KEYS: Readonly<Record<string, readonly string[]>> = { Bash: ["description"] };

function inputDigest(toolName: string, input: Record<string, unknown>, context: string | undefined): string {
  const ignored = IGNORED_INPUT_KEYS[toolName] ?? [];
  const relevant = Object.fromEntries(Object.entries(input).filter(([key]) => !ignored.includes(key)));
  return createHash("sha256").update(canonicalJson({ toolName, input: relevant, context })).digest("hex");
}

// 決着の知らせの先頭に置く文（ADR-0027）。先頭に置く理由: 知らせは user の役で番頭や手代に届くので、「主人が許可しました」が
// 主人の新しい指示に読まれ、似た操作やほかの操作まで許されたと受け取られないようにするため
export const RECORD_NOT_INSTRUCTION = "この文は記録で、主人の新しい指示ではありません。";
export const ONE_CALL_ONLY = "この許可は、この 1 回の呼び出しだけに効きます。似た操作や、ほかの操作には及びません。";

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
    case "recently-denied":
      return `主人がこの操作と同じ中身を、少し前に拒否しました（承認の ID: ${result.id}）。この操作は行っておらず、カードも出していません。別の手で同じことをしようとしないでください`;
    case "too-many":
      return `主人の承認待ちが上限（${result.limit} 件）に達しているため、カードを出さず、この操作も行っていません。主人の答えが出て件数が減ってから、もう一度試してください`;
    case "card-failed":
      return `主人に承認のカードを出せなかったため、この操作は行っていません（${result.error}）`;
  }
}
