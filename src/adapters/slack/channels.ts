import type { ChannelLookup, ChannelResolution } from "../../agent-definition-policy";

type SlackChannel = { id?: string; name?: string; is_member?: boolean };

/** Slack の WebClient のうち、チャンネル名を引くのに使う部分。channels:read と groups:read が要る */
export type ChannelsClient = {
  conversations: {
    list(args: { types: string; exclude_archived: boolean; limit: number; cursor?: string }): Promise<{ channels?: SlackChannel[]; response_metadata?: { next_cursor?: string } }>;
  };
};

// 一度に引く数の上限。Slack が勧める範囲の上の方にして、往復を減らす
const PAGE_LIMIT = 1000;
// たどるページの上限。チャンネルが極端に多いワークスペースでも、引き当てが終わらないまま止まらないようにする
const MAX_PAGES = 50;

/**
 * agent の定義に書いたチャンネル名を ID に引き当てる表を作る（ADR-0037「話せるチャンネル」）。
 * 同じ名前が二つあれば引き当てない理由: 取り違えたチャンネルを、主人のカードに出して効かせないため
 */
export async function slackChannelLookup(client: ChannelsClient): Promise<ChannelLookup> {
  const byName = new Map<string, ChannelResolution | "duplicate">();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await client.conversations.list({ types: "public_channel,private_channel", exclude_archived: true, limit: PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) });
    for (const channel of response.channels ?? []) {
      if (channel.id === undefined || channel.name === undefined) continue;
      byName.set(channel.name, byName.has(channel.name) ? "duplicate" : channel.is_member === true ? { kind: "found", id: channel.id } : { kind: "not-member", id: channel.id });
    }
    cursor = response.response_metadata?.next_cursor || undefined;
    if (cursor === undefined) break;
  }
  if (cursor !== undefined) throw new Error(`チャンネルが多すぎて、${MAX_PAGES} ページで引き終えられませんでした`);
  return (name) => {
    const found = byName.get(name);
    return found === undefined || found === "duplicate" ? { kind: "missing" } : found;
  };
}
