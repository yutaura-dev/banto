import { describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ApprovalState } from "../../src/worker/approval-desk";
import { FileApprovalStore } from "../../src/worker/approval-store";

async function tempPath(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "banto-approvals-")), "nested", "approvals.json");
}

const STATE: ApprovalState = {
  pending: [
    {
      id: "a-1",
      requester: { kind: "worker", threadId: "slack:C:1", origin: "delegate" },
      toolName: "Bash",
      input: { command: "ls" },
      digest: "1".repeat(64),
      card: { threadId: "slack:C:1", messageId: "111.222" },
      askedAt: 1,
      expiresAt: 2,
    },
    { id: "a-2", requester: { kind: "main" }, toolName: "mcp__banto__deploy", input: { sha: "x" }, digest: "2".repeat(64), askedAt: 3, expiresAt: 4 },
  ],
  grants: [{ id: "a-3", requester: { kind: "main" }, toolName: "Bash", digest: "d".repeat(64), grantedAt: 5, expiresAt: 6 }],
  outbox: [{ id: "a-4", requester: { kind: "worker", threadId: "slack:C:2", origin: "owner" }, toolName: "Bash", outcome: { kind: "allow", by: "owner-1" } }],
};

const EMPTY: ApprovalState = { pending: [], grants: [], outbox: [] };

describe("FileApprovalStore", () => {
  it("初めて開いたときは、承認待ちも許可も無い", async () => {
    const { state } = await FileApprovalStore.open(await tempPath());

    expect(state).toEqual(EMPTY);
  });

  it("保存したものを、開き直すと読める", async () => {
    const path = await tempPath();
    const { store } = await FileApprovalStore.open(path);

    await store.save(STATE);
    const reopened = await FileApprovalStore.open(path);

    expect(reopened.state).toEqual(STATE);
  });

  it("続けて保存しても、最後に保存したものが残る", async () => {
    const path = await tempPath();
    const { store } = await FileApprovalStore.open(path);

    await Promise.all([store.save(STATE), store.save(EMPTY)]);

    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(EMPTY);
  });

  it("形の合わない項目は読み飛ばす", async () => {
    const path = await tempPath();
    const { store } = await FileApprovalStore.open(path);
    await store.save(STATE);
    const broken = JSON.parse(await readFile(path, "utf8"));
    broken.pending.push({ id: "a-9", requester: { kind: "someone" }, toolName: "Bash", input: {}, askedAt: 1, expiresAt: 2 });
    broken.grants.push({ id: "a-8", requester: { kind: "main" }, toolName: "Bash", grantedAt: 1, expiresAt: 2 });
    await writeFile(path, JSON.stringify(broken));

    const reopened = await FileApprovalStore.open(path);

    expect(reopened.state).toEqual(STATE);
  });

  it("壊れたファイルは、退避して知らせたうえで空として開く", async () => {
    const path = await tempPath();
    const { store } = await FileApprovalStore.open(path);
    await store.save(STATE);
    await writeFile(path, "{ not json");
    const reports: { error: unknown; backupPath: string | undefined }[] = [];

    const reopened = await FileApprovalStore.open(path, { onCorrupt: (error, backupPath) => reports.push({ error, backupPath }), now: () => 1234 });

    expect(reopened.state).toEqual(EMPTY);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.backupPath).toBe(`${path}.corrupt-1234`);
    expect(await readFile(`${path}.corrupt-1234`, "utf8")).toBe("{ not json");
    expect(await readdir(dirname(path))).not.toContain("approvals.json");
  });

  it("outbox の無い前の形のファイルは、outbox を空として読む", async () => {
    const path = await tempPath();
    const { store } = await FileApprovalStore.open(path);
    await store.save(STATE);
    const { outbox: _, ...legacy } = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify(legacy));

    const reopened = await FileApprovalStore.open(path);

    expect(reopened.state.outbox).toEqual([]);
    expect(reopened.state.pending).toEqual(STATE.pending);
  });

  it("記録のファイルは、持ち主だけが読み書きできる", async () => {
    const path = await tempPath();
    const { store } = await FileApprovalStore.open(path);

    await store.save(STATE);

    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});
