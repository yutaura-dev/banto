export type RepoTarget = { org: string; repo: string; base?: string };

export type TargetParse = { kind: "target"; target: RepoTarget; prompt: string } | { kind: "missing" } | { kind: "invalid" };

const TARGET_PREFIX = /^\[([^\]]*)\]\s*/;
// 先頭を . にさせない理由: "." ".." ".git" で、リポジトリの置き場の外や git の内部を指させないため
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
// 先頭を - にさせない理由: git の引数に渡したときにオプションとして読まれないようにするため
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

export function parseTarget(text: string): TargetParse {
  const matched = TARGET_PREFIX.exec(text);
  if (matched === null) return { kind: "missing" };
  const [spec = "", prompt] = [matched[1], text.slice(matched[0].length).trim()];
  const [path = "", base, ...restOfSpec] = spec.split("@");
  const [org = "", repo = "", ...restOfPath] = path.split("/");
  const valid =
    restOfSpec.length === 0 &&
    restOfPath.length === 0 &&
    NAME.test(org) &&
    NAME.test(repo) &&
    (base === undefined || (BRANCH.test(base) && !base.includes(".."))) &&
    prompt.length > 0;
  if (!valid) return { kind: "invalid" };
  return { kind: "target", target: base === undefined ? { org, repo } : { org, repo, base }, prompt };
}
