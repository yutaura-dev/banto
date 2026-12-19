import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SupervisorInstaller } from "../../src/main/supervisor";

const SUPERVISOR = "#!/usr/bin/env bash\necho supervisor v1\n";
const BANTO_UNIT = "[Service]\nExecStart=bun v1\n";
const DEPLOY_UNIT = "[Service]\nExecStart=banto-deploy %i\n";

let root: string;
let origin: string;
let supervisorDir: string;
let unitsDir: string;
let reloads: number;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
}

function commit(files: Record<string, string>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(origin, path)), { recursive: true });
    writeFileSync(join(origin, path), content);
  }
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "change");
  return git(origin, "rev-parse", "HEAD");
}

function installed(files: { supervisor?: string; banto?: string; deploy?: string }): void {
  mkdirSync(supervisorDir, { recursive: true });
  mkdirSync(unitsDir, { recursive: true });
  if (files.supervisor !== undefined) {
    writeFileSync(join(supervisorDir, "banto-deploy"), files.supervisor);
    chmodSync(join(supervisorDir, "banto-deploy"), 0o755);
  }
  if (files.banto !== undefined) writeFileSync(join(unitsDir, "banto.service"), files.banto);
  if (files.deploy !== undefined) writeFileSync(join(unitsDir, "banto-deploy@.service"), files.deploy);
}

function installer({ reloadFails = false } = {}): SupervisorInstaller {
  return new SupervisorInstaller({
    repo: origin,
    sourceGitDir: join(root, "state", "source.git"),
    supervisorDir,
    unitsDir,
    reloadUnits: async () => {
      if (reloadFails) throw new Error("daemon-reload に失敗");
      reloads++;
    },
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "banto-supervisor-"));
  origin = join(root, "origin");
  supervisorDir = join(root, "state", "supervisor");
  unitsDir = join(root, "config", "systemd", "user");
  reloads = 0;
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const V1 = { "deploy/banto-deploy": SUPERVISOR, "deploy/systemd/banto.service": BANTO_UNIT, "deploy/systemd/banto-deploy@.service": DEPLOY_UNIT };

describe("SupervisorInstaller.changes", () => {
  it("入っている監督役と unit が sha の中身と同じなら、何も変わらないと返す", async () => {
    const sha = commit(V1);
    installed({ supervisor: SUPERVISOR, banto: BANTO_UNIT, deploy: DEPLOY_UNIT });

    expect(await installer().changes(sha)).toEqual([]);
  });

  it("sha の監督役や unit が入っているものと違えば、そのファイルを返す", async () => {
    commit(V1);
    const sha = commit({ "deploy/banto-deploy": "#!/usr/bin/env bash\necho v2\n", "deploy/systemd/banto.service": "[Service]\nExecStart=bun v2\n" });
    installed({ supervisor: SUPERVISOR, banto: BANTO_UNIT, deploy: DEPLOY_UNIT });

    expect(await installer().changes(sha)).toEqual(["deploy/banto-deploy", "deploy/systemd/banto.service"]);
  });

  it("sha で増えた unit や、まだ入っていないファイルも変わるものとして返す", async () => {
    const sha = commit({ ...V1, "deploy/systemd/banto-sweep.timer": "[Timer]\n" });
    installed({ supervisor: SUPERVISOR, banto: BANTO_UNIT });

    expect(await installer().changes(sha)).toEqual(["deploy/systemd/banto-deploy@.service", "deploy/systemd/banto-sweep.timer"]);
  });

  it("deploy/ 以下でも監督役でないファイル（README や install.sh）は比べない", async () => {
    const sha = commit({ ...V1, "deploy/README.md": "読んで\n", "deploy/install.sh": "#!/bin/sh\n" });
    installed({ supervisor: SUPERVISOR, banto: BANTO_UNIT, deploy: DEPLOY_UNIT });

    expect(await installer().changes(sha)).toEqual([]);
  });

  it("origin から sha を取れなければエラーにする", async () => {
    commit(V1);

    await expect(installer().changes("c".repeat(40))).rejects.toThrow();
  });
});

describe("SupervisorInstaller.install", () => {
  it("sha の中身で変わったファイルだけを入れ替え、unit を読み直させる", async () => {
    commit(V1);
    const sha = commit({ "deploy/banto-deploy": "#!/usr/bin/env bash\necho v2\n" });
    installed({ supervisor: SUPERVISOR, banto: BANTO_UNIT, deploy: DEPLOY_UNIT });

    const replaced = await installer().install(sha);

    expect(replaced).toEqual(["deploy/banto-deploy"]);
    expect(readFileSync(join(supervisorDir, "banto-deploy"), "utf8")).toBe("#!/usr/bin/env bash\necho v2\n");
    expect(statSync(join(supervisorDir, "banto-deploy")).mode & 0o777).toBe(0o755);
    expect(reloads).toBe(1);
  });

  it("入れ替える前のファイルを .prev として残す", async () => {
    commit(V1);
    const sha = commit({ "deploy/systemd/banto.service": "[Service]\nExecStart=bun v2\n" });
    installed({ supervisor: SUPERVISOR, banto: BANTO_UNIT, deploy: DEPLOY_UNIT });

    await installer().install(sha);

    expect(readFileSync(join(unitsDir, "banto.service"), "utf8")).toBe("[Service]\nExecStart=bun v2\n");
    expect(statSync(join(unitsDir, "banto.service")).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(unitsDir, "banto.service.prev"), "utf8")).toBe(BANTO_UNIT);
    expect(existsSync(join(supervisorDir, "banto-deploy.prev"))).toBe(false);
  });

  it("変わるファイルが無ければ、何もせず unit も読み直させない", async () => {
    const sha = commit(V1);
    installed({ supervisor: SUPERVISOR, banto: BANTO_UNIT, deploy: DEPLOY_UNIT });

    expect(await installer().install(sha)).toEqual([]);
    expect(reloads).toBe(0);
  });

  it("unit を読み直せなければエラーにする", async () => {
    commit(V1);
    const sha = commit({ "deploy/banto-deploy": "#!/usr/bin/env bash\necho v2\n" });
    installed({ supervisor: SUPERVISOR, banto: BANTO_UNIT, deploy: DEPLOY_UNIT });

    await expect(installer({ reloadFails: true }).install(sha)).rejects.toThrow("daemon-reload");
  });
});
