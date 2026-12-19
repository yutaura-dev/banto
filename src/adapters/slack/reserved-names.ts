import type { ReservedName } from "../../persona-identity";

type SlackUser = { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } };

/** Slack の WebClient のうち、主人と app の名前を引くのに使う部分。どれも users:read で足りる */
export type ReservedNamesClient = {
  auth: { test(): Promise<{ user?: string; user_id?: string; bot_id?: string }> };
  users: { info(args: { user: string }): Promise<{ user?: SlackUser }> };
  bots: { info(args: { bot: string }): Promise<{ bot?: { name?: string } }> };
};

const OWNER = "主人の表示名";
const APP = "banto の app の名前";
// Chat SDK に渡している bot の名前。Slack から引けなくても、いつも断る
const BANTO = "banto";

/**
 * 人格の名前と重なってはいけない、主人と banto の app の名前を Slack から引く（ADR-0037「表示名とアイコンで、ほかと見分けられる」）。
 * 主人は表示名・実名・ハンドルのどれでも見分けられるので、すべて返す。
 * 主人の名前を引けなければ投げる理由: 確かめられないまま新しい名前を効かせないため。app の名前は引けなくても banto の名前で断る
 */
export async function slackReservedNames(client: ReservedNamesClient, ownerId: string): Promise<ReservedName[]> {
  const owner = (await client.users.info({ user: ownerId })).user;
  if (owner === undefined) throw new Error("主人のユーザー情報を引けませんでした");
  const auth = await client.auth.test();
  const bot = auth.bot_id === undefined ? undefined : (await client.bots.info({ bot: auth.bot_id })).bot;
  const botUser = auth.user_id === undefined ? undefined : (await client.users.info({ user: auth.user_id })).user;
  return [
    ...userNames(owner).map((name) => ({ label: OWNER, name })),
    ...[BANTO, bot?.name, auth.user, ...(botUser === undefined ? [] : userNames(botUser))].map((name) => ({ label: APP, name })),
  ].filter((item): item is ReservedName => typeof item.name === "string" && item.name.trim() !== "");
}

function userNames(user: SlackUser): (string | undefined)[] {
  return [user.profile?.display_name, user.profile?.real_name, user.real_name, user.name];
}
