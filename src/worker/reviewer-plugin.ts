import { bareRepo, LOCAL_GIT_TIMEOUT_MS, type Git } from "../git";
import { syncMirrorRef, type MirrorRepo, type ReviewMirrorOptions } from "./review-mirror";
import { REVIEWER_PLUGIN_NAME, SPECIALIST_REVIEWERS } from "./reviewer-guard";

/**
 * レビュー役に渡す webapp-review と専門レビュワーの中身と、それを読んだ commit（ADR-0030）。
 * agents には、main にあった専門レビュワーだけが入る
 */
export type ReviewerPlugin = { commit: string; skill: string; agents: Record<string, string> };

const MAIN_REF = { remote: "refs/heads/main", local: "refs/banto/heads/main" };
const PLUGIN_ROOT = `plugins/${REVIEWER_PLUGIN_NAME}`;
const SKILL_PATH = `${PLUGIN_ROOT}/skills/webapp-review/SKILL.md`;
const AGENTS_DIR = `${PLUGIN_ROOT}/agents`;
// ふつうのファイルだけを読む。symlink（120000）を読まない理由: 中身は指す先のパスにすぎず、webapp-review の手順として読ませるものではないため
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);

/**
 * webapp-review を持つ marketplace のリポジトリの main の先頭を、banto 専用の bare clone（root の下）に取り、
 * その commit から webapp-review の SKILL.md と専門レビュワーの agent を読む（ADR-0030）。
 * main だけから読む理由: レビュー対象の PR の checkout・手代の作業場所・主人の ~/.claude/plugins・ほかのブランチは、
 * レビューされる側か手代が触れうる側か、main より古いことがあり、レビューの手順をそれに決めさせないため。
 * 取れなければ投げる。前に取った版で黙って続けない
 */
export async function fetchReviewerPlugin(root: string, repo: MirrorRepo, git: Git, options: ReviewMirrorOptions = {}): Promise<ReviewerPlugin> {
  return syncMirrorRef(root, repo, MAIN_REF, git, options, async (mirror, commit) => {
    const local = { cwd: mirror, repo: bareRepo(mirror), timeout: LOCAL_GIT_TIMEOUT_MS, ...(options.signal === undefined ? {} : { signal: options.signal }) };
    const blobs = await regularFiles(git, local, commit);
    const read = (oid: string) => git(["cat-file", "blob", oid], local);
    const skillOid = blobs.get(SKILL_PATH);
    if (skillOid === undefined) throw new Error(`main（${commit}）に webapp-review の SKILL.md（${SKILL_PATH}）がありません`);
    const agents: Record<string, string> = {};
    for (const name of SPECIALIST_REVIEWERS) {
      const oid = blobs.get(`${AGENTS_DIR}/${name}.md`);
      if (oid !== undefined) agents[name] = await read(oid);
    }
    return { commit, skill: await read(skillOid), agents };
  });
}

/** commit の木のうち、SKILL.md と agents の下にあるふつうのファイルの、パスと blob の対応 */
async function regularFiles(git: Git, options: Parameters<Git>[1], commit: string): Promise<Map<string, string>> {
  const listed = await git(["ls-tree", "-r", "-z", "--full-tree", commit, "--", SKILL_PATH, AGENTS_DIR], options);
  const blobs = new Map<string, string>();
  for (const entry of listed.split("\0")) {
    const match = /^(\d{6}) blob ([0-9a-f]{40,64})\t(.+)$/s.exec(entry);
    if (match === null) continue;
    const [, mode, oid, path] = match;
    if (mode !== undefined && oid !== undefined && path !== undefined && REGULAR_FILE_MODES.has(mode)) blobs.set(path, oid);
  }
  return blobs;
}

// GitHub の owner と repo の名前に使える文字だけを通す。. と .. を断る理由: URL と mirror のパスを組み立てるため
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** BANTO_REVIEWER_PLUGIN_REPO（owner/name）を読む。形が違えば undefined */
export function parseReviewerPluginRepo(value: string | undefined): MirrorRepo | undefined {
  const [owner, name, ...rest] = (value ?? "").split("/");
  if (rest.length > 0 || owner === undefined || name === undefined) return undefined;
  if (!OWNER.test(owner) || !NAME.test(name) || name === "." || name === "..") return undefined;
  return { owner, name };
}
