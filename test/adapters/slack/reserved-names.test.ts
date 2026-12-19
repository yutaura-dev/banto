import { describe, expect, it } from "bun:test";
import { slackReservedNames, type ReservedNamesClient } from "../../../src/adapters/slack/reserved-names";

type User = { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } };

function fakeClient(overrides: Partial<{ users: Record<string, User>; bot: { name?: string }; auth: { user?: string; user_id?: string; bot_id?: string } }> = {}): ReservedNamesClient {
  const users: Record<string, User> = overrides.users ?? {
    UOWNER: { name: "owner-handle", real_name: "Owner Real", profile: { display_name: "OwnerDisplay", real_name: "Owner Real" } },
    UBOT: { name: "bantobot", real_name: "banto", profile: { display_name: "", real_name: "banto" } },
  };
  return {
    auth: { test: async () => overrides.auth ?? { user: "bantobot", user_id: "UBOT", bot_id: "BBOT" } },
    users: {
      info: async ({ user }) => {
        const found = users[user];
        if (found === undefined) throw new Error("user_not_found");
        return { user: found };
      },
    },
    bots: { info: async () => ({ bot: overrides.bot ?? { name: "banto app" } }) },
  };
}

describe("slackReservedNames", () => {
  it("主人の表示名・実名・ハンドルと、app の名前・bot の名前を返す", async () => {
    const names = await slackReservedNames(fakeClient(), "UOWNER");

    expect(names).toContainEqual({ label: "主人の表示名", name: "OwnerDisplay" });
    expect(names).toContainEqual({ label: "主人の表示名", name: "Owner Real" });
    expect(names).toContainEqual({ label: "主人の表示名", name: "owner-handle" });
    expect(names).toContainEqual({ label: "banto の app の名前", name: "banto app" });
    expect(names).toContainEqual({ label: "banto の app の名前", name: "bantobot" });
    expect(names).toContainEqual({ label: "banto の app の名前", name: "banto" });
  });

  it("空の名前は返さない", async () => {
    const names = await slackReservedNames(fakeClient(), "UOWNER");

    expect(names.every((item) => item.name.trim() !== "")).toBe(true);
  });

  it("主人の名前を引けなければ投げる（確かめられないまま効かせないため）", async () => {
    await expect(slackReservedNames(fakeClient({ users: {} }), "UOWNER")).rejects.toThrow();
  });
});
