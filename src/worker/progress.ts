/** 手代の様子として会話の場に出すもの。推論（thinking）は含めない。 */
export type WorkerEvent =
  | { kind: "text"; text: string }
  | { kind: "tool-started"; id: string; name: string; summary: string }
  | { kind: "tool-finished"; id: string; name: string; ok: boolean };

const SUMMARY_LIMIT = 200;

type ContentBlock = { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; is_error?: unknown };

export class ProgressTracker {
  private readonly toolNames = new Map<string, string>();

  read(message: unknown): WorkerEvent[] {
    const { type, message: body } = message as { type?: unknown; message?: { content?: unknown } };
    const content = Array.isArray(body?.content) ? (body.content as ContentBlock[]) : [];
    if (type === "assistant") return content.flatMap((block) => this.fromAssistant(block));
    if (type === "user") return content.flatMap((block) => this.fromToolResult(block));
    return [];
  }

  private fromAssistant(block: ContentBlock): WorkerEvent[] {
    if (block.type === "text" && typeof block.text === "string") return [{ kind: "text", text: block.text }];
    if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      this.toolNames.set(block.id, block.name);
      return [{ kind: "tool-started", id: block.id, name: block.name, summary: JSON.stringify(block.input ?? {}).slice(0, SUMMARY_LIMIT) }];
    }
    return [];
  }

  private fromToolResult(block: ContentBlock): WorkerEvent[] {
    if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") return [];
    const name = this.toolNames.get(block.tool_use_id) ?? "tool";
    return [{ kind: "tool-finished", id: block.tool_use_id, name, ok: block.is_error !== true }];
  }
}
