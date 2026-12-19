/** 分けた断片のうち、続きがあるものの末尾に付ける印。 */
export const CONTINUED_MARK = "\n\n（次の投稿に続きます）";
const FENCE = "```";
const FENCE_CLOSE = `\n${FENCE}`;
// 開き直すときは言語名だけを引き継ぐ。開きの行をそのまま写すと、行が長いときに残りが縮まず、分け終わらないため
const REOPENED_FENCE = /^```[^\s`]{0,20}/;

/**
 * 会話の場の 1 通に収まらない文を、どれも limit 文字以下の断片に分ける。
 * 切り詰めずに分ける理由: 手代の最後の報告のような長い文こそ全文を読みたいため。
 * 段落・行の切れ目を優先して切り、コードブロックの途中で切るときは前で閉じて次で開き直す。
 */
export function splitForMessage(text: string, limit: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const budget = limit - CONTINUED_MARK.length - FENCE_CLOSE.length;
    if (budget <= 0) throw new Error(`limit ${limit} is too small to split a message`);
    let head = rest.slice(0, breakPoint(rest, budget));
    rest = rest.slice(head.length);
    const opener = openFence(head);
    if (opener !== undefined) {
      head += FENCE_CLOSE;
      rest = `${opener}\n${rest}`;
    }
    pieces.push(head + CONTINUED_MARK);
  }
  pieces.push(rest);
  return pieces;
}

function breakPoint(text: string, budget: number): number {
  const window = text.slice(0, budget);
  // 前半の切れ目まで戻らない理由: 断片が細かくなり、投稿の数が増えるため
  const floor = Math.floor(budget / 2);
  for (const separator of ["\n\n", "\n"]) {
    const at = window.lastIndexOf(separator);
    if (at >= floor) return at + separator.length;
  }
  const code = text.charCodeAt(budget - 1);
  // サロゲートペアの前半で切ると、両方の断片に壊れた文字が出るため
  return code >= 0xd800 && code <= 0xdbff && budget > 1 ? budget - 1 : budget;
}

/** text の終わりでコードブロックが開いたままなら、その開きの行を返す。 */
function openFence(text: string): string | undefined {
  let opener: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.trimStart().startsWith(FENCE)) continue;
    opener = opener === undefined ? (line.trimStart().match(REOPENED_FENCE)?.[0] ?? FENCE) : undefined;
  }
  return opener;
}

/** 長い文を分けて、前の投稿が終わってから次を投稿する。並べて送ると順番が入れ替わることがあるため。 */
export async function postInPieces(text: string, limit: number, post: (piece: string) => Promise<void>): Promise<void> {
  for (const piece of splitForMessage(text, limit)) await post(piece);
}
