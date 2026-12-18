import { describe, expect, it } from "bun:test";
import { newerInOrder } from "../../../src/adapters/chat/history";

const at = (messageId: string) => ({ messageId });

describe("newerInOrder", () => {
  it("読んだ位置より新しい投稿だけを、古い順に並べる", () => {
    expect(newerInOrder([[at("300.000"), at("100.000")], [at("200.500")]], "150.000").map((m) => m.messageId)).toEqual(["200.500", "300.000"]);
  });

  it("チャンネルとスレッドの両方で取れた同じ投稿は、1 件にまとめる", () => {
    expect(newerInOrder([[at("200.000")], [at("200.000"), at("250.000")]], "100.000").map((m) => m.messageId)).toEqual(["200.000", "250.000"]);
  });

  it("位置は小数点以下の桁まで数として比べる", () => {
    expect(newerInOrder([[at("100.000010"), at("100.000009")]], "100.000009").map((m) => m.messageId)).toEqual(["100.000010"]);
  });
});
