import { describe, expect, it } from "bun:test";
import { MAIN_INSTRUCTIONS } from "../../src/main/instructions";

describe("番頭の役割の文", () => {
  it("banto 自身の PR は、レビューしてから番頭がマージしてよいと伝える", () => {
    expect(MAIN_INSTRUCTIONS).toContain("yutaura-dev/banto");
    expect(MAIN_INSTRUCTIONS).toContain("webapp-review");
    expect(MAIN_INSTRUCTIONS).toContain("マージ");
  });

  it("ほかのリポジトリの PR のマージは、主人に聞くと伝える", () => {
    expect(MAIN_INSTRUCTIONS).toContain("ほかのリポジトリの PR は、マージしてよいか主人に聞いてください");
  });

  it("監督役を変えた PR は、マージのあと主人に install.sh を頼むと伝える", () => {
    expect(MAIN_INSTRUCTIONS).toContain("deploy/install.sh");
  });
});
