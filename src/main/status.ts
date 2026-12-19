import { ProgressTracker, type WorkerEvent } from "../worker/progress";

export type StatusTask = { id: string; title: string; status: "in_progress" | "complete" | "error" };
/** 番頭がいま何をしているかの表示。title はいまの様子、tasks はこの番で使った道具。 */
export type StatusView = { title: string; tasks: StatusTask[] };

export type StatusHandle = { update(view: StatusView): Promise<void>; remove(): Promise<void> };
/** 表示を出す場所。会話の場の固有の形（Slack の plan ブロックなど）は adapter が持つ。 */
export type StatusSurface = { post(view: StatusView): Promise<StatusHandle> };

export type MainStatusDeps = {
  surface: StatusSurface;
  minIntervalMs: number;
  clock: { now(): number; sleep(ms: number): Promise<void> };
  onError: (error: unknown) => void;
};

const THINKING = "考え中…";
const AWAITING_APPROVAL = "主人の承認を待っています";
const DONE = "終わりました";
const CURRENT_TASK_ID = "now";
// 並べる道具の数。plan ブロックは 50 件までで、多すぎても読めないため、直近のものだけにする
const MAX_TASKS = 20;

const TOOL_LABELS: Record<string, string> = {
  mcp__banto__post: "#main に投稿",
  mcp__banto__reply: "スレッドに返信",
  mcp__banto__delegate: "担当に依頼",
  mcp__banto__continue: "担当に続きを依頼",
  mcp__banto__answer: "担当の相談に答える",
  mcp__banto__deploy: "デプロイ",
  mcp__banto__nixos_switch: "NixOS の switch",
};

/**
 * 番頭が動いているあいだ、会話の場に 1 通だけ様子を出し、書き換え、番が終わったら消す。
 * 番頭は道具でしか書かないので、考えているあいだは会話の場から止まって見えるため。
 * 書き換えは minIntervalMs あけ、そのあいだの変化は最新の 1 回にまとめる（chat.update は Tier 3 のため）。
 */
export class MainStatus {
  private tracker = new ProgressTracker();
  private turn: StatusView | undefined;
  private finishedTasks: StatusTask[] = [];
  private shown: { handle: StatusHandle; view: StatusView } | undefined;
  private lastWriteAt = Number.NEGATIVE_INFINITY;
  // 状態の知らせ（session_state_changed）が届くセッションでは、待ちに戻った知らせで番の終わりを決める。
  // 結果（result）で決めない理由: 結果のあとも裏で動く仕事（サブエージェントなど）が残ることがあるため
  private stateEvents = false;
  private draining: Promise<void> = Promise.resolve();
  private running = false;
  private again = false;

  constructor(private readonly deps: MainStatusDeps) {}

  inputSent(): void {
    this.begin();
    this.sync();
  }

  observe(message: unknown): void {
    const { type, subtype, state } = message as { type?: unknown; subtype?: unknown; state?: unknown };
    if (type === "system" && subtype === "session_state_changed") {
      this.stateEvents = true;
      if (state === "idle") return this.end();
      this.begin();
      if (state === "requires_action" && this.turn !== undefined) this.turn.title = AWAITING_APPROVAL;
      return this.sync();
    }
    if (type === "result") {
      if (!this.stateEvents) this.end();
      return;
    }
    if (type !== "assistant" && type !== "user") return;
    // 番が終わったあとの動きでも出し直す理由: 続けて届いた入力を、前の番の続きとして処理することがあるため
    this.begin();
    for (const event of this.tracker.read(message)) this.apply(event);
    this.sync();
  }

  ended(): void {
    this.end();
  }

  settled(): Promise<void> {
    return this.draining;
  }

  private begin(): void {
    if (this.turn !== undefined) return;
    this.tracker = new ProgressTracker();
    this.turn = { title: THINKING, tasks: [] };
  }

  private end(): void {
    if (this.turn === undefined) return;
    this.finishedTasks = this.turn.tasks.map((task) => (task.status === "in_progress" ? { ...task, status: "complete" } : task));
    this.turn = undefined;
    this.sync();
  }

  private apply(event: WorkerEvent): void {
    const turn = this.turn;
    if (turn === undefined) return;
    switch (event.kind) {
      case "thinking":
        turn.title = THINKING;
        return;
      case "tool-started": {
        const label = TOOL_LABELS[event.name] ?? event.name;
        turn.title = `${label} を実行中`;
        turn.tasks = [...turn.tasks, { id: event.id, title: label, status: "in_progress" as const }].slice(-MAX_TASKS);
        return;
      }
      case "tool-finished":
        turn.tasks = turn.tasks.map((task) => (task.id === event.id ? { ...task, status: event.ok ? "complete" : "error" } : task));
        return;
      case "text":
        return;
    }
  }

  private sync(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.draining = this.drain();
  }

  private async drain(): Promise<void> {
    try {
      do {
        this.again = false;
        await this.step();
      } while (this.again);
    } finally {
      this.running = false;
    }
  }

  private async step(): Promise<void> {
    const desired = this.turn === undefined ? undefined : viewWhileRunning(this.turn);
    if (desired === undefined) return this.remove();
    if (this.shown !== undefined && JSON.stringify(this.shown.view) === JSON.stringify(desired)) return;
    const wait = this.lastWriteAt + this.deps.minIntervalMs - this.deps.clock.now();
    if (wait > 0) {
      await this.deps.clock.sleep(wait);
      // 待つあいだに変わった様子や、終わったことを拾い直す
      this.again = true;
      return;
    }
    this.lastWriteAt = this.deps.clock.now();
    try {
      if (this.shown === undefined) this.shown = { handle: await this.deps.surface.post(desired), view: desired };
      else {
        await this.shown.handle.update(desired);
        this.shown.view = desired;
      }
    } catch (error) {
      this.deps.onError(error);
    }
  }

  private async remove(): Promise<void> {
    const shown = this.shown;
    if (shown === undefined) return;
    this.shown = undefined;
    try {
      await shown.handle.remove();
    } catch (error) {
      this.deps.onError(error);
      // 消せなかったら完了の形にする理由: 考え中のまま残ると、番頭が動き続けているように見えるため
      await shown.handle.update(finishedView(this.finishedTasks)).catch(this.deps.onError);
    }
  }
}

// 実行中の道具が無いときにいまの様子を足す理由: 道具がすべて終わって次を考えているあいだは tasks がすべて完了になり、
// Slack の plan ブロックが全体を完了（☑）として描いて、「考え中…」なのに終わったように見えるため。
// adapter で足さない理由: adapter からは、番が続いているのか終わったのかを見分けられないため
function viewWhileRunning(turn: StatusView): StatusView {
  const running = turn.tasks.some((task) => task.status === "in_progress");
  return { title: turn.title, tasks: running ? [...turn.tasks] : [...turn.tasks, { id: CURRENT_TASK_ID, title: turn.title, status: "in_progress" }] };
}

// 道具を使わなかった番でも、終わったことを完了のタスクとして入れる理由: tasks が空だと adapter がいまの様子を実行中として足し、
// 「終わりました」なのに動いているように見えるため
function finishedView(tasks: StatusTask[]): StatusView {
  return { title: DONE, tasks: tasks.length > 0 ? tasks : [{ id: CURRENT_TASK_ID, title: DONE, status: "complete" }] };
}
