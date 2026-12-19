/** 重なりを断る相手の名前。label は主人への知らせに出す「何と重なったか」 */
export type ReservedName = { label: string; name: string };

type Identity = { name: string; iconEmoji: string };

// 空白・句読点・記号を外す理由: 「ban to」「ban-to!」のように、見た目でほぼ同じに読める名前を同じとみなすため
const IGNORED_IN_NAME = /[\s\p{P}\p{S}]/gu;
const HIRAGANA = /[ぁ-ゖ]/g;
const KANA_OFFSET = 0x60;

/**
 * 名前を比べるための形にそろえる（ADR-0037「表示名とアイコンで、ほかと見分けられる」）。
 * NFKC で全角半角と半角カナをそろえ、大文字小文字をそろえ、ひらがなをカタカナに寄せ、空白と記号を外す。
 * 記号を外すと空になる名前（記号だけの名前）は、記号を残して比べる。空同士を同じとみなすと、記号だけの名前どうしがすべて重なるため
 */
export function nameKey(name: string): string {
  const folded = name
    .normalize("NFKC")
    .toLowerCase()
    .replace(HIRAGANA, (char) => String.fromCodePoint((char.codePointAt(0) ?? 0) + KANA_OFFSET));
  const stripped = folded.replace(IGNORED_IN_NAME, "");
  return stripped === "" ? folded.replace(/\s/gu, "") : stripped;
}

export function iconKey(icon: string): string {
  return icon.normalize("NFKC").toLowerCase().replace(/^:|:$/g, "").replaceAll("-", "_");
}

/** 重なった相手の label を返す。アイコンは主人と app には無い（画像）ので、ほかの役とだけ比べる */
export function findIdentityConflict(candidate: Identity, other: { label: string; persona: Identity }, reserved: readonly ReservedName[]): string | undefined {
  const key = nameKey(candidate.name);
  if (nameKey(other.persona.name) === key) return `${other.label}の名前`;
  if (iconKey(other.persona.iconEmoji) === iconKey(candidate.iconEmoji)) return `${other.label}のアイコン`;
  return reserved.find((item) => item.name.trim() !== "" && nameKey(item.name) === key)?.label;
}
