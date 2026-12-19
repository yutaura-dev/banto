import { describe, expect, it } from "bun:test";
import { redactSecrets } from "../../src/main/redact";

describe("redactSecrets", () => {
  it("トークンらしい文字列を伏せる", () => {
    const text = "token=xoxb-1234-5678-abcdEFGH\nkey sk-ant-api03-SECRETvalue\nAuthorization: Bearer abc.def-ghi\n";

    const redacted = redactSecrets(text, {});

    expect(redacted).not.toContain("xoxb-1234");
    expect(redacted).not.toContain("SECRETvalue");
    expect(redacted).not.toContain("abc.def-ghi");
    expect(redacted).toContain("Authorization: Bearer [伏せました]");
  });

  it("Slack の app トークンと、小文字の bearer の値も伏せる", () => {
    const redacted = redactSecrets("app=xapp-1-A0123-4567-abcdef\nauthorization: bearer lowercase.secret\n", {});

    expect(redacted).not.toContain("xapp-1-A0123");
    expect(redacted).not.toContain("lowercase.secret");
  });

  it("環境変数にあるトークンや鍵の値は、形によらずそのまま伏せる", () => {
    const env = { BANTO_SLACK_APP_TOKEN: "plain-looking-app-secret", ANTHROPIC_AUTH_TOKEN: "another/odd+secret=" };

    const redacted = redactSecrets("connecting with plain-looking-app-secret\nauth another/odd+secret= ok\n", env);

    expect(redacted).toBe("connecting with [伏せました]\nauth [伏せました] ok\n");
  });

  it("環境変数の秘匿値は、先頭 8 文字以上が一致する部分も伏せる", () => {
    const redacted = redactSecrets("途中で切れた値 plain-looking-ap\n", { BANTO_SLACK_APP_TOKEN: "plain-looking-app-secret" });

    expect(redacted).toBe("途中で切れた値 [伏せました]\n");
  });

  it("先頭 7 文字までしか一致しない部分と、秘匿値らしくない名前の環境変数の値は伏せない", () => {
    const env = { BANTO_SLACK_APP_TOKEN: "plain-looking-app-secret", HOME: "/home/someone" };

    const redacted = redactSecrets("plain-l だけなら伏せない /home/someone\n", env);

    expect(redacted).toBe("plain-l だけなら伏せない /home/someone\n");
  });
});
