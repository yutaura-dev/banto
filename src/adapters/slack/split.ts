const FENCE = "```";
const CLOSING_FENCE_LENGTH = "\n".length + FENCE.length;

/** 投稿 1 件の上限に収まるよう、行の切れ目で分ける。コードブロックをまたぐときは閉じて開き直す。 */
export function splitMarkdown(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let lines: string[] = [];
  let length = 0;
  let openFence: string | undefined;

  const flush = () => {
    chunks.push(openFence === undefined ? lines.join("\n") : `${lines.join("\n")}\n${FENCE}`);
    lines = openFence === undefined ? [] : [openFence];
    length = openFence?.length ?? 0;
  };

  for (const rawLine of text.split("\n")) {
    const width = limit - (openFence === undefined ? 0 : openFence.length + 1 + CLOSING_FENCE_LENGTH);
    for (const line of wrap(rawLine, Math.max(1, width))) {
      const fenceAfter = line.startsWith(FENCE) ? (openFence === undefined ? line : undefined) : openFence;
      const capacity = limit - (fenceAfter === undefined ? 0 : CLOSING_FENCE_LENGTH);
      const added = (lines.length === 0 ? 0 : 1) + line.length;
      if (lines.length > 0 && length + added > capacity) flush();
      length += (lines.length === 0 ? 0 : 1) + line.length;
      lines.push(line);
      openFence = fenceAfter;
    }
  }
  if (lines.length > 0) chunks.push(lines.join("\n"));
  return chunks;
}

function wrap(line: string, width: number): string[] {
  if (line.length <= width) return [line];
  const pieces: string[] = [];
  for (let start = 0; start < line.length; start += width) pieces.push(line.slice(start, start + width));
  return pieces;
}
