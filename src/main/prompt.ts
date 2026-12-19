import type { MainMessage } from "./message";

export function formatForMain(messages: readonly MainMessage[]): string {
  return messages.map(formatOne).join("\n\n");
}

function formatOne(message: MainMessage): string {
  const kind = message.startsThread ? "new-thread" : "reply";
  return `<message thread_id="${escape(message.threadId)}" message_id="${escape(message.messageId)}" kind="${kind}">\n${escape(message.text)}\n</message>`;
}

export function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** 属性や本文に入れる文。escape に加え、改行を空白にして、知らせの 1 行の形を崩さない */
export function escapeAttribute(text: string): string {
  return escape(text).replace(/[\r\n]+/g, " ");
}
