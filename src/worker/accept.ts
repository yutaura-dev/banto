import type { WorkerMessage } from "./message";

export function acceptsMessage(message: WorkerMessage, trustedAuthorIds: ReadonlySet<string>): boolean {
  return trustedAuthorIds.has(message.authorId) && message.text.trim() !== "";
}
