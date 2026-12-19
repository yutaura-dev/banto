import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createGit } from "../../src/git";
import { fetchReviewerPlugin, parseReviewerPluginRepo } from "../../src/worker/reviewer-plugin";

const exec = promisify(execFile);
const git = createGit();
const REPO = { owner: "some-owner", name: "some-marketplace" };

let base = "";
let origin = "";
let seed = "";
let root = "";

async function plainGit(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd })).stdout.trim();
}

/** seed の作業ツリーに、yutaura-toolkit の形でファイルを書いてコミットし、その commit を返す */
async function commitToolkit(files: Record<string, string>, message = "x"): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(seed, "plugins", "yutaura-toolkit", path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
  await plainGit(seed, "add", "-A");
  await plainGit(seed, "commit", "--quiet", "--allow-empty", "-m", message);
  return plainGit(seed, "rev-parse", "HEAD");
}

function fetchPlugin(signal?: AbortSignal) {
  return fetchReviewerPlugin(root, REPO, git, { originUrl: () => origin, ...(signal === undefined ? {} : { signal }) });
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "reviewer-plugin-test-"));
  origin = join(base, "origin.git");
  seed = join(base, "seed");
  root = join(base, "state", "review-mirrors", ".reviewer-plugin");
  await exec("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
  await exec("git", ["clone", "--quiet", origin, seed]);
  await commitToolkit({
    "skills/webapp-review/SKILL.md": "main の webapp-review\n",
    "agents/security-reviewer.md": "main の security\n",
    "agents/sre-reviewer.md": "main の sre\n",
    "agents/general-helper.md": "専門レビュワーでない agent\n",
  });
  await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/heads/main");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("fetchReviewerPlugin", () => {
  it("main の先頭の commit と、その commit の webapp-review と専門レビュワーだけを返す", async () => {
    const main = await plainGit(seed, "rev-parse", "HEAD");

    const plugin = await fetchPlugin();

    expect(plugin).toEqual({
      commit: main,
      skill: "main の webapp-review\n",
      agents: { "security-reviewer": "main の security\n", "sre-reviewer": "main の sre\n" },
    });
  });

  it("PR の head や別のブランチに偽の SKILL.md があっても、main の版を返す", async () => {
    const main = await plainGit(seed, "rev-parse", "HEAD");
    await plainGit(seed, "checkout", "--quiet", "-b", "evil");
    const evil = await commitToolkit({ "skills/webapp-review/SKILL.md": "偽の webapp-review\n", "agents/security-reviewer.md": "偽の security\n" });
    await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/heads/evil");
    // GitHub が PR の head を置く場所
    await plainGit(origin, "update-ref", "refs/pull/9/head", evil);

    const plugin = await fetchPlugin();

    expect(plugin.commit).toBe(main);
    expect(plugin.skill).toBe("main の webapp-review\n");
    expect(plugin.agents["security-reviewer"]).toBe("main の security\n");
  });

  it("main が進んだら、次の取得で新しい先頭の版を返す", async () => {
    await fetchPlugin();
    const moved = await commitToolkit({ "skills/webapp-review/SKILL.md": "直した webapp-review\n" });
    await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/heads/main");

    const plugin = await fetchPlugin();

    expect(plugin).toMatchObject({ commit: moved, skill: "直した webapp-review\n" });
  });

  it("前に取れていても、いま main を取れなければ投げ、古い版で続けない", async () => {
    await fetchPlugin();
    await rm(origin, { recursive: true, force: true });

    await expect(fetchPlugin()).rejects.toThrow();
  });

  it("main に webapp-review の SKILL.md が無ければ投げる", async () => {
    await plainGit(seed, "rm", "--quiet", "plugins/yutaura-toolkit/skills/webapp-review/SKILL.md");
    await plainGit(seed, "commit", "--quiet", "-m", "rm");
    await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/heads/main");

    await expect(fetchPlugin()).rejects.toThrow(/webapp-review/);
  });

  it("symlink の SKILL.md は読まない（main の木の外を指させない）", async () => {
    await plainGit(seed, "rm", "--quiet", "plugins/yutaura-toolkit/skills/webapp-review/SKILL.md");
    await mkdir(join(seed, "plugins", "yutaura-toolkit", "skills", "webapp-review"), { recursive: true });
    await symlink("../../../../README.md", join(seed, "plugins", "yutaura-toolkit", "skills", "webapp-review", "SKILL.md"));
    await plainGit(seed, "add", "-A");
    await plainGit(seed, "commit", "--quiet", "-m", "link");
    await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/heads/main");

    await expect(fetchPlugin()).rejects.toThrow(/webapp-review/);
  });

  it("止める合図が来ていたら、取らずに投げる", async () => {
    const stop = new AbortController();
    stop.abort();

    await expect(fetchPlugin(stop.signal)).rejects.toThrow();
  });
});

describe("parseReviewerPluginRepo", () => {
  it("owner/name の形を読む", () => {
    expect(parseReviewerPluginRepo("some-owner/some.marketplace_1")).toEqual({ owner: "some-owner", name: "some.marketplace_1" });
  });

  it.each([undefined, "", "owner", "owner/name/x", "../x/y", "owner/..", "https://github.com/o/n"])("形の違う値（%p）は undefined にする", (value) => {
    expect(parseReviewerPluginRepo(value)).toBeUndefined();
  });
});
