/** 手代の様子として会話の場に出すもの。推論（thinking）は、考えていることだけを出し、中身は含めない。 */
export type WorkerEvent =
  | { kind: "thinking" }
  | { kind: "text"; text: string }
  | { kind: "tool-started"; id: string; name: string; summary: string }
  | { kind: "tool-finished"; id: string; name: string; ok: boolean };

const SUMMARY_LIMIT = 200;

type ContentBlock = { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; is_error?: unknown };

export class ProgressTracker {
  private readonly toolNames = new Map<string, string>();
  private readonly running = new Set<string>();

  read(message: unknown): WorkerEvent[] {
    const { type, subtype, message: body } = message as { type?: unknown; subtype?: unknown; message?: { content?: unknown } };
    // 動き始めを出す理由: 最初の応答が届くまで数秒〜数十秒かかり、その間なにも出ないと止まって見えるため
    if (type === "system" && subtype === "init") return [{ kind: "thinking" }];
    const content = Array.isArray(body?.content) ? (body.content as ContentBlock[]) : [];
    if (type === "assistant") return content.flatMap((block) => this.fromAssistant(block));
    if (type === "user") return this.fromToolResults(content);
    return [];
  }

  private fromAssistant(block: ContentBlock): WorkerEvent[] {
    // 推論の中身を出さない理由: 試行錯誤の途中の文で、主人が読むものとして書かれていないため
    if (block.type === "thinking" || block.type === "redacted_thinking") return [{ kind: "thinking" }];
    if (block.type === "text" && typeof block.text === "string") return [{ kind: "text", text: block.text }];
    if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      this.toolNames.set(block.id, block.name);
      this.running.add(block.id);
      return [{ kind: "tool-started", id: block.id, name: block.name, summary: JSON.stringify(block.input ?? {}).slice(0, SUMMARY_LIMIT) }];
    }
    return [];
  }

  private fromToolResults(content: ContentBlock[]): WorkerEvent[] {
    const finished = content.flatMap((block) => this.fromToolResult(block));
    // 結果がそろったときだけ考え中にする理由: 並べて呼んだツールが残っている間は、まだ次を考え始めていないため
    return finished.length > 0 && this.running.size === 0 ? [...finished, { kind: "thinking" }] : finished;
  }

  private fromToolResult(block: ContentBlock): WorkerEvent[] {
    if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") return [];
    this.running.delete(block.tool_use_id);
    const name = this.toolNames.get(block.tool_use_id) ?? "tool";
    return [{ kind: "tool-finished", id: block.tool_use_id, name, ok: block.is_error !== true }];
  }
}
