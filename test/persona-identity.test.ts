import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonaFiles, personaRejectNotice, identityCardInput, type Persona, type PersonaRejection, type PersonaRole } from "../src/persona";
import { findIdentityConflict, iconKey, nameKey, type ReservedName } from "../src/persona-identity";
import type { ApprovalOutcome } from "../src/worker/approval";

const DEFAULTS: Record<PersonaRole, Persona> = {
  chief: { name: "既定のチーフ", iconEmoji: ":default-chief:", character: "既定のチーフの人柄" },
  developer: { name: "既定の担当", iconEmoji: ":default-dev:", character: "既定の担当の人柄" },
};

function personaFile(name: string, icon: string, character = "慎重で、率直に話す。"): string {
  return `---\ndisplay_name: ${name}\nicon_emoji: "${icon}"\n---\n${character}\n`;
}

describe("nameKey", () => {
  it("全角と半角、大文字と小文字、空白、記号の違いを無くしてそろえる", () => {
    expect(nameKey("Ｂａｎｔｏ")).toBe(nameKey("banto"));
    expect(nameKey("BANTO")).toBe(nameKey("banto"));
    expect(nameKey(" ban　to ")).toBe(nameKey("banto"));
    expect(nameKey("ban-to!")).toBe(nameKey("banto"));
    expect(nameKey("ﾊﾞﾝﾄｳ")).toBe(nameKey("バントウ"));
  });

  it("ひらがなとカタカナの違いを無くしてそろえる", () => {
    expect(nameKey("ばんとう")).toBe(nameKey("バントウ"));
  });

  it("違う名前は違うままにする", () => {
    expect(nameKey("王翦")).not.toBe(nameKey("蒙恬"));
  });

  it("記号だけの名前は、記号を残して比べる（空同士で重なったとしない）", () => {
    expect(nameKey("★")).not.toBe(nameKey("☆"));
  });
});

describe("iconKey", () => {
  it("大文字と小文字、ハイフンと下線の違いを無くしてそろえる", () => {
    expect(iconKey(":Banto-Ousen:")).toBe(iconKey(":banto_ousen:"));
  });
});

describe("findIdentityConflict", () => {
  const reserved: ReservedName[] = [
    { label: "主人の表示名", name: "OwnerName" },
    { label: "banto の app の名前", name: "banto" },
  ];

  it("ほかの役の名前と重なれば、その相手を返す", () => {
    const conflict = findIdentityConflict({ name: "おうせん", iconEmoji: ":a:" }, { label: "担当", persona: { name: "オウセン", iconEmoji: ":b:" } }, reserved);
    expect(conflict).toBe("担当の名前");
  });

  it("ほかの役のアイコンと重なれば、その相手を返す", () => {
    const conflict = findIdentityConflict({ name: "王翦", iconEmoji: ":Same-Icon:" }, { label: "担当", persona: { name: "蒙恬", iconEmoji: ":same_icon:" } }, reserved);
    expect(conflict).toBe("担当のアイコン");
  });

  it("主人の表示名や app の名前と重なれば、その相手を返す", () => {
    const other = { label: "担当", persona: { name: "蒙恬", iconEmoji: ":b:" } };
    expect(findIdentityConflict({ name: "ｏｗｎｅｒｎａｍｅ", iconEmoji: ":a:" }, other, reserved)).toBe("主人の表示名");
    expect(findIdentityConflict({ name: "BANTO", iconEmoji: ":a:" }, other, reserved)).toBe("banto の app の名前");
  });

  it("どれとも重ならなければ undefined を返す", () => {
    expect(findIdentityConflict({ name: "王翦", iconEmoji: ":a:" }, { label: "担当", persona: { name: "蒙恬", iconEmoji: ":b:" } }, reserved)).toBeUndefined();
  });
});

describe("PersonaFiles が名前とアイコンの変更を主人のカードに出すとき", () => {
  let root: string;
  let dir: string;
  let seenPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "banto-persona-identity-"));
    dir = join(root, "agents");
    seenPath = join(root, "persona-seen.json");
    await mkdir(dir);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  type Ask = { role: PersonaRole; before: Persona | undefined; after: Persona; resolve: (outcome: ApprovalOutcome) => void };

  function open(options: { reserved?: () => Promise<ReservedName[]>; now?: () => number; autoAllow?: boolean } = {}) {
    const asks: Ask[] = [];
    const changes: Persona[] = [];
    const rejections: PersonaRejection[] = [];
    const files = new PersonaFiles({
      dir,
      defaults: DEFAULTS,
      warn: () => {},
      seenPath,
      now: options.now ?? (() => 0),
      onChange: (_role, persona) => void changes.push(persona),
      onReject: (_role, rejection) => void rejections.push(rejection),
      identity: {
        reservedNames: options.reserved ?? (async () => [{ label: "主人の表示名", name: "OwnerName" }]),
        ask: (role, change) =>
          options.autoAllow === true
            ? Promise.resolve({ kind: "allow", by: "owner" })
            : new Promise((resolve) => void asks.push({ role, before: change.before, after: change.after, resolve })),
      },
    });
    return { files, asks, changes, rejections };
  }

  // カードを待っているあいだは idle が返らないので、until を渡したときは条件が満たされるまでだけ待つ
  async function settle(files: PersonaFiles, until?: () => boolean): Promise<void> {
    if (until === undefined) return files.idle();
    for (let i = 0; i < 50 && !until(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
  }

  async function approveBoth(): Promise<void> {
    const { files } = open({ autoAllow: true });
    await files.get("chief");
    await files.get("developer");
    await files.idle();
  }

  it("覚えた値が無いときは、既定のままでも変わったものとしてカードに出し、許されるまで既定で動く", async () => {
    const { files, asks } = open();

    expect(await files.get("chief")).toEqual(DEFAULTS.chief);
    await settle(files, () => asks.length > 0);

    expect(asks.map((ask) => [ask.role, ask.before, ask.after.name])).toEqual([["chief", undefined, DEFAULTS.chief.name]]);
  });

  it("名前が変わったら、主人が許すまで前の名前とアイコンで動き、許したら新しい人格を使う", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":banto-ousen:"));
    const { files, asks, changes } = open();

    expect(await files.get("chief")).toEqual(DEFAULTS.chief);
    await settle(files, () => asks.length > 0);
    expect(asks.map((ask) => [ask.before?.name, ask.after.name])).toEqual([[DEFAULTS.chief.name, "王翦"]]);
    expect(await files.get("chief")).toEqual(DEFAULTS.chief);

    asks[0]?.resolve({ kind: "allow", by: "owner" });
    await settle(files);

    expect(await files.get("chief")).toMatchObject({ name: "王翦", iconEmoji: ":banto-ousen:" });
    expect(JSON.parse(await readFile(seenPath, "utf8")).approved.chief.name).toBe("王翦");
    // カードが主人への知らせを兼ねるので、別に変わったとは知らせない
    expect(changes).toEqual([]);
  });

  it("アイコンだけが変わっても、カードに出す", async () => {
    await approveBoth();
    await writeFile(join(dir, "developer.md"), personaFile(DEFAULTS.developer.name, ":new-icon:", DEFAULTS.developer.character));
    const { files, asks } = open();

    expect(await files.get("developer")).toEqual(DEFAULTS.developer);
    await settle(files, () => asks.length > 0);

    expect(asks.map((ask) => ask.after.iconEmoji)).toEqual([":new-icon:"]);
  });

  it("人格の文だけが変わったときは、カードに出さず、今までどおり知らせて使う", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile(DEFAULTS.chief.name, DEFAULTS.chief.iconEmoji, "朗らかに話す。"));
    const { files, asks, changes } = open();

    await files.get("chief");
    await files.idle();

    expect(asks).toEqual([]);
    expect(changes.map((persona) => persona.character)).toEqual(["朗らかに話す。"]);
    expect(await files.get("chief")).toMatchObject({ character: "朗らかに話す。" });
  });

  it("カードを待つあいだ何度読んでも、カードは一度だけ出す", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":banto-ousen:"));
    const { files, asks } = open();

    await Promise.all([files.get("chief"), files.get("chief"), files.get("chief")]);
    await settle(files, () => asks.length > 0);
    await files.get("chief");

    expect(asks).toHaveLength(1);
    asks[0]?.resolve({ kind: "cancelled" });
    await files.idle();
  });

  it("カードを出したあとにファイルがまた変わったら、許しても新しい中身にも古い中身にも効かせない", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":banto-ousen:"));
    const { files, asks } = open();
    await files.get("chief");
    await settle(files, () => asks.length > 0);

    await writeFile(join(dir, "chief.md"), personaFile("偽の王翦", ":banto-ousen:"));
    asks[0]?.resolve({ kind: "allow", by: "owner" });
    await settle(files);

    expect(JSON.parse(await readFile(seenPath, "utf8")).approved.chief.name).toBe(DEFAULTS.chief.name);
    expect(await files.get("chief")).toEqual(DEFAULTS.chief);
    await settle(files, () => asks.length > 1);
    expect(asks.map((ask) => ask.after.name)).toEqual(["王翦", "偽の王翦"]);
    asks[1]?.resolve({ kind: "cancelled" });
    await files.idle();
  });

  it("カードを待つあいだにファイルがまた変わっても、同じ役のカードは 1 枚までにし、前のカードが片づいてから新しい中身を尋ねる", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":banto-ousen:"));
    const { files, asks } = open();
    await files.get("chief");
    await settle(files, () => asks.length > 0);

    await writeFile(join(dir, "chief.md"), personaFile("王騎", ":banto-ouki:"));
    await files.get("chief");
    await settle(files, () => asks.length > 1);
    expect(asks).toHaveLength(1);

    asks[0]?.resolve({ kind: "deny", by: "owner" });
    await settle(files, () => false);
    await files.get("chief");
    await settle(files, () => asks.length > 1);

    expect(asks.map((ask) => ask.after.name)).toEqual(["王翦", "王騎"]);
    asks[1]?.resolve({ kind: "cancelled" });
    await files.idle();
  });

  it("主人が拒んだら前の値のまま動き、同じ中身では再起動してもカードを出し直さない", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":banto-ousen:"));
    const first = open();
    await first.files.get("chief");
    await settle(first.files, () => first.asks.length > 0);
    first.asks[0]?.resolve({ kind: "deny", by: "owner" });
    await settle(first.files);

    expect(await first.files.get("chief")).toEqual(DEFAULTS.chief);
    const second = open();
    expect(await second.files.get("chief")).toEqual(DEFAULTS.chief);
    await second.files.idle();

    expect(first.asks).toHaveLength(1);
    expect(second.asks).toEqual([]);
  });

  it("期限が切れたら前の値のまま動き、同じプロセスではカードを出し直さない", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":banto-ousen:"));
    const { files, asks } = open();
    await files.get("chief");
    await settle(files, () => asks.length > 0);
    asks[0]?.resolve({ kind: "expired" });
    await settle(files);

    expect(await files.get("chief")).toEqual(DEFAULTS.chief);
    await files.idle();

    expect(asks).toHaveLength(1);
  });

  it("banto が立ち上がり直して取り消されたら前の値のまま動き、立ち上がったあとにカードを出し直す", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":banto-ousen:"));
    const first = open();
    await first.files.get("chief");
    await settle(first.files, () => first.asks.length > 0);
    first.asks[0]?.resolve({ kind: "cancelled" });
    await settle(first.files);
    expect(await first.files.get("chief")).toEqual(DEFAULTS.chief);

    const second = open();
    expect(await second.files.get("chief")).toEqual(DEFAULTS.chief);
    await settle(second.files, () => second.asks.length > 0);

    expect(second.asks.map((ask) => ask.after.name)).toEqual(["王翦"]);
    second.asks[0]?.resolve({ kind: "cancelled" });
    await second.files.idle();
  });

  it("覚えた記録が読めないときは、変わったものとしてカードに出す", async () => {
    await approveBoth();
    await writeFile(seenPath, "{壊れた");
    const { files, asks } = open();

    await files.get("chief");
    await settle(files, () => asks.length > 0);

    expect(asks.map((ask) => [ask.before, ask.after.name])).toEqual([[undefined, DEFAULTS.chief.name]]);
    asks[0]?.resolve({ kind: "cancelled" });
    await files.idle();
  });

  it("ほかの役と名前が重なれば、カードに出さずに断り、前の値のまま動いて知らせる", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile(DEFAULTS.developer.name, ":banto-ousen:"));
    const { files, asks, rejections } = open();

    expect(await files.get("chief")).toEqual(DEFAULTS.chief);
    await settle(files, () => rejections.length > 0);

    expect(asks).toEqual([]);
    expect(rejections.map((rejection) => (rejection.kind === "conflict" ? rejection.with : rejection.kind))).toEqual(["担当の名前"]);
    expect(await files.get("chief")).toEqual(DEFAULTS.chief);
  });

  it("ほかの役とアイコンが重なれば断る", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", DEFAULTS.developer.iconEmoji));
    const { files, asks, rejections } = open();

    await files.get("chief");
    await settle(files, () => rejections.length > 0);

    expect(asks).toEqual([]);
    expect(rejections.map((rejection) => rejection.kind === "conflict" && rejection.with)).toEqual(["担当のアイコン"]);
  });

  it("主人の表示名や app の名前と重なれば断る", async () => {
    await approveBoth();
    await writeFile(join(dir, "developer.md"), personaFile("ＯＷＮＥＲＮＡＭＥ", ":dev:"));
    const { files, asks, rejections } = open();

    await files.get("developer");
    await settle(files, () => rejections.length > 0);

    expect(asks).toEqual([]);
    expect(rejections.map((rejection) => rejection.kind === "conflict" && rejection.with)).toEqual(["主人の表示名"]);
  });

  it("断った中身は、再起動しても知らせ直さない（知らせが届いたあと）", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile(DEFAULTS.developer.name, ":banto-ousen:"));
    const first = open();
    await first.files.get("chief");
    await settle(first.files, () => first.rejections.length > 0);

    const second = open();
    await second.files.get("chief");
    await second.files.idle();

    expect(second.rejections).toEqual([]);
    expect(second.asks).toEqual([]);
  });

  it("許したときにほかの役が同じ名前になっていたら、効かせずに断る", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":chief-new:"));
    await writeFile(join(dir, "developer.md"), personaFile("王翦", ":dev-new:"));
    const { files, asks, rejections } = open();
    await files.get("chief");
    await files.get("developer");
    await settle(files, () => asks.length > 1);

    asks.find((ask) => ask.role === "developer")?.resolve({ kind: "allow", by: "owner" });
    await settle(files, () => false);
    asks.find((ask) => ask.role === "chief")?.resolve({ kind: "allow", by: "owner" });
    await settle(files, () => rejections.length > 0);

    expect(await files.get("developer")).toMatchObject({ name: "王翦" });
    expect(await files.get("chief")).toEqual(DEFAULTS.chief);
    expect(rejections.map((rejection) => rejection.kind === "conflict" && rejection.with)).toEqual(["担当の名前"]);
  });

  it("チーフと担当のカードを続けて許しても、同じ名前で効くのは先に効いたほうだけにする", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":chief-new:"));
    await writeFile(join(dir, "developer.md"), personaFile("王翦", ":dev-new:"));
    // 名前を引くのを、二つの呼び出しがそろうまで（そろわなければ少し待って）返さない。二つの許しの確かめが重なる順を、偶然に任せず作るため
    const waiting: (() => void)[] = [];
    const reserved = () =>
      new Promise<ReservedName[]>((resolve) => {
        waiting.push(() => resolve([]));
        const release = () => waiting.splice(0).forEach((done) => done());
        if (waiting.length >= 2) release();
        else setTimeout(release, 20);
      });
    const { files, asks, rejections } = open({ reserved });
    await files.get("chief");
    await files.get("developer");
    await settle(files, () => asks.length > 1);

    for (const ask of asks) ask.resolve({ kind: "allow", by: "owner" });
    await settle(files, () => rejections.length > 0);
    await files.idle();

    const approved = JSON.parse(await readFile(seenPath, "utf8")).approved;
    expect([approved.chief.name, approved.developer.name].filter((name) => name === "王翦")).toHaveLength(1);
    expect(rejections).toHaveLength(1);
  });

  it("主人や app の名前を引けないときは、カードに出さずに前の値のまま動き、間を置いてやり直す", async () => {
    await approveBoth();
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":banto-ousen:"));
    let clock = 0;
    let fail = true;
    const { files, asks } = open({
      now: () => clock,
      reserved: async () => {
        if (fail) throw new Error("ratelimited");
        return [];
      },
    });

    await files.get("chief");
    await files.idle();
    await files.get("chief");
    await files.idle();
    expect(asks).toEqual([]);

    fail = false;
    clock += 60 * 60 * 1000;
    await files.get("chief");
    await settle(files, () => asks.length > 0);

    expect(asks.map((ask) => ask.after.name)).toEqual(["王翦"]);
    asks[0]?.resolve({ kind: "cancelled" });
    await files.idle();
  });

  it("ファイルを消して既定に戻すときも、名前とアイコンが変わるならカードに出す", async () => {
    await writeFile(join(dir, "chief.md"), personaFile("王翦", ":banto-ousen:"));
    await approveBoth();
    await rm(join(dir, "chief.md"));
    const { files, asks } = open();

    expect(await files.get("chief")).toMatchObject({ name: "王翦" });
    await settle(files, () => asks.length > 0);

    expect(asks.map((ask) => [ask.before?.name, ask.after.name])).toEqual([["王翦", DEFAULTS.chief.name]]);
    asks[0]?.resolve({ kind: "cancelled" });
    await files.idle();
  });
});

describe("identityCardInput", () => {
  it("どの役の名前とアイコンが、何から何に変わるかと、人格の文を見せる", () => {
    const input = identityCardInput("developer", DEFAULTS.developer, { name: "蒙恬", iconEmoji: ":moten:", character: "飄々としている。" });

    expect(input).toMatchObject({
      role: "担当",
      before: { name: DEFAULTS.developer.name, icon: DEFAULTS.developer.iconEmoji },
      after: { name: "蒙恬", icon: ":moten:" },
      character: "飄々としている。",
    });
  });

  it("覚えた値が無ければ、そう書く", () => {
    expect(identityCardInput("chief", undefined, DEFAULTS.chief).before).toBe("（覚えた値がありません）");
  });
});

describe("personaRejectNotice の重なり", () => {
  it("何と重なったかと、前の値のまま動くことを書く", () => {
    const text = personaRejectNotice("chief", { kind: "conflict", with: "担当の名前", persona: { name: "蒙恬", iconEmoji: ":a:", character: "x" } });

    expect(text).toContain("担当の名前");
    expect(text).toContain("前の名前とアイコンのまま");
  });
});
