import { describe, expect, it } from "bun:test";
import { slackChannelLookup, type ChannelsClient } from "../../../src/adapters/slack/channels";

type Page = Awaited<ReturnType<ChannelsClient["conversations"]["list"]>>;

function client(pages: Page[]): { client: ChannelsClient; calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    client: {
      conversations: {
        list: async (args) => {
          calls.push(args);
          return pages[calls.length - 1] ?? { channels: [] };
        },
      },
    },
  };
}

describe("slackChannelLookup", () => {
  it("チャンネル名を ID に引き当て、app が入っていないチャンネルと無いチャンネルを見分ける", async () => {
    const { client: slack } = client([
      {
        channels: [
          { id: "C000WORK", name: "work", is_member: true },
          { id: "C000OUT", name: "outside", is_member: false },
        ],
      },
    ]);

    const lookup = await slackChannelLookup(slack);

    expect(lookup("work")).toEqual({ kind: "found", id: "C000WORK" });
    expect(lookup("outside")).toEqual({ kind: "not-member", id: "C000OUT" });
    expect(lookup("nowhere")).toEqual({ kind: "missing" });
  });

  it("次のページがあれば、たどって引く", async () => {
    const { client: slack, calls } = client([
      { channels: [{ id: "C1", name: "one", is_member: true }], response_metadata: { next_cursor: "next" } },
      { channels: [{ id: "C2", name: "two", is_member: true }] },
    ]);

    const lookup = await slackChannelLookup(slack);

    expect(lookup("two")).toEqual({ kind: "found", id: "C2" });
    expect(calls[1]?.cursor).toBe("next");
  });

  it("同じ名前のチャンネルが二つあれば、取り違えないよう引き当てない", async () => {
    const { client: slack } = client([
      {
        channels: [
          { id: "C1", name: "dup", is_member: true },
          { id: "C2", name: "dup", is_member: true },
        ],
      },
    ]);

    expect((await slackChannelLookup(slack))("dup")).toEqual({ kind: "missing" });
  });
});
