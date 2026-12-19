const REDACTED_MARK = "[伏せました]";
const MIN_SECRET_LENGTH = 8;
const SECRET_NAME = /TOKEN|KEY|SECRET|PASSWORD/;
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/xox[a-z]+[-.][A-Za-z0-9.-]+/g, REDACTED_MARK],
  [/xapp-[A-Za-z0-9-]+/g, REDACTED_MARK],
  [/sk-[A-Za-z0-9_-]{8,}/g, REDACTED_MARK],
  [/([Bb][Ee][Aa][Rr][Ee][Rr]\s+)[^\s"']+/g, `$1${REDACTED_MARK}`],
];

/**
 * 会話の場に出すログから秘匿値を伏せる。伏せ方は監督役（deploy/banto-deploy の redact）と同じにする。
 * 監督役の bash を呼ばずに TS で持つ理由: 監督役は単体で動く script で、関数だけを取り出して呼ぶ口が無いため
 */
export function redactSecrets(text: string, env: Record<string, string | undefined>): string {
  return redactPatterns(redactEnvValues(text, env));
}

// 形での当てはめより先に、env にある実際の値を伏せる。形だけでは、決まった接頭辞のない秘匿値を取りこぼすため
function redactEnvValues(text: string, env: Record<string, string | undefined>): string {
  let redacted = text;
  for (const [name, value] of Object.entries(env)) {
    if (!SECRET_NAME.test(name) || value === undefined || value.length < MIN_SECRET_LENGTH) continue;
    // 前半だけでも伏せる理由: ログの行が値の途中で切れていると、値そのものとは一致せず前半が出てしまうため。
    // 長い順に置き換えるのは、短い前半を先に伏せて、続きの部分だけが残らないようにするため
    for (let length = value.length; length >= MIN_SECRET_LENGTH; length--) {
      redacted = redacted.replaceAll(value.slice(0, length), REDACTED_MARK);
    }
  }
  return redacted;
}

function redactPatterns(text: string): string {
  return SECRET_PATTERNS.reduce((redacted, [pattern, replacement]) => redacted.replace(pattern, replacement), text);
}
