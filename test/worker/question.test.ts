import { describe, expect, it } from "bun:test";
import { parseQuestions, questionNote, unansweredMessage, visibleText } from "../../src/worker/question";

const option = (label: string) => ({ label, description: `${label} の説明` });
const question = (text: string, options = [option("A"), option("B")]) => ({ question: text, header: "H", options, multiSelect: false });

describe("parseQuestions", () => {
  it("質問が 1〜4 問、選択肢が 2〜4 個なら読む", () => {
    const input = { questions: [1, 2, 3, 4].map((n) => question(`問${n}`, [option("A"), option("B"), option("C"), option("D")])) };

    expect(parseQuestions(input)).toHaveLength(4);
  });

  it("質問が 0 問か 5 問以上なら読まない", () => {
    expect(parseQuestions({ questions: [] })).toBeUndefined();
    expect(parseQuestions({ questions: [1, 2, 3, 4, 5].map((n) => question(`問${n}`)) })).toBeUndefined();
  });

  it("選択肢が 1 個以下か 5 個以上の質問があれば読まない", () => {
    expect(parseQuestions({ questions: [question("問", [option("A")])] })).toBeUndefined();
    expect(parseQuestions({ questions: [question("問", ["A", "B", "C", "D", "E"].map(option))] })).toBeUndefined();
  });

  it("質問・ヘッダ・ラベル・説明のどれかが 500 字を超えれば読まない", () => {
    const long = "あ".repeat(501);

    expect(parseQuestions({ questions: [question("あ".repeat(500))] })).toHaveLength(1);
    expect(parseQuestions({ questions: [question(long)] })).toBeUndefined();
    expect(parseQuestions({ questions: [{ ...question("問"), header: long }] })).toBeUndefined();
    expect(parseQuestions({ questions: [question("問", [option(long), option("B")])] })).toBeUndefined();
    expect(parseQuestions({ questions: [question("問", [{ label: "A", description: long }, option("B")])] })).toBeUndefined();
  });

  it("答えの鍵に使うので、質問の文は書き換えずに読む", () => {
    expect(parseQuestions({ questions: [question("一行目\n二行目")] })?.[0]?.question).toBe("一行目\n二行目");
  });
});

describe("visibleText", () => {
  it("改行と制御文字を空白に置き換え、見た目で別の行や囲みを装えないようにする", () => {
    expect(visibleText("一行目\n2. [偽] 二行目\r\t\u0000\u001b[31m 終わり")).toBe("一行目 2. [偽] 二行目    [31m 終わり");
  });
});

describe("questionNote", () => {
  it("担当のスレッドに残す相談は、質問に改行があっても一行にする", () => {
    expect(questionNote({ id: "q-1", questions: [question("一行目\n二行目")] })).not.toContain("\n");
  });
});

describe("unansweredMessage", () => {
  it("再起動で取り消したときは、立ち上がり直したあとに続きから再開するので、ここで止めて終えるよう担当に伝える", () => {
    const message = unansweredMessage({ kind: "cancelled" });

    expect(message).toContain("再開");
    expect(message).toContain("止めて");
  });
});
