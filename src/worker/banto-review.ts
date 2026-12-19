import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PullRequestRef } from "./review";

/**
 * banto 自身の PR に、webapp-review に加えて banto だけの決まりのレビューをかける（ADR-0030）。
 * 決まりの skill は banto のリポジトリに置き、動いているリリース（デプロイ済みの main）の中の版だけを使う。
 */

/** banto の決まりのレビューをかけるリポジトリ */
export const BANTO_REPOSITORY = "yutaura-dev/banto";

/** リリースの根から見た、banto の決まりの skill の置き場所 */
export const BANTO_REVIEW_SKILL_FILE = "review-skills/banto-review/SKILL.md";

export const BANTO_REVIEW_PLUGIN_NAME = "banto";
export const BANTO_REVIEW_SKILL = `${BANTO_REVIEW_PLUGIN_NAME}:banto-review`;

// URL 全体を固定の形で当てる理由: 部分一致だと、クエリや別のパスに banto の URL を埋めた PR を banto のものと取り違えるため
const PULL_REQUEST_URL = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/\d+$/;

export function isBantoPullRequest(pr: PullRequestRef): boolean {
  const match = PULL_REQUEST_URL.exec(pr.url);
  if (match === null) return false;
  // 大文字小文字を無視する理由: GitHub の owner と repo の名前は大文字小文字を区別しないため
  return `${match[1]}/${match[2]}`.toLowerCase() === BANTO_REPOSITORY;
}

/**
 * リリースの根から banto の決まりの skill を読む。無いか空なら投げる。
 * banto は起動のときにこれを呼び、読んだ中身を持ち続ける。レビューのたびに読み直さない理由:
 * 置き場所（current）はデプロイで次のリリースへ付け替わるので、読み直すと、まだ動いていない版の決まりでレビューしうるため
 */
export async function loadBantoReviewSkill(releaseRoot: string): Promise<string> {
  const text = await readFile(join(releaseRoot, BANTO_REVIEW_SKILL_FILE), "utf8");
  if (text.trim() === "") throw new Error(`${BANTO_REVIEW_SKILL_FILE} が空です`);
  return text;
}
