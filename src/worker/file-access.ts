import { join, resolve } from "node:path";
import type { BashSandboxSettings } from "./bash-sandbox";

/** 値を見せない .env のファイル（.env.local、.env.development.local など）の名前。 */
export const SECRET_ENV_FILE_PATTERN = /^\.env(\.[^/]+)?\.local$/;

// `//` で始める理由: Claude Code の権限ルールでは `/` 始まりが設定ファイルからの相対になり、
// `//` 始まりだけがファイルシステムの根からの絶対パスになるため。`//**/` でどの深さの .env*.local にも当てる。
// Edit も拒む理由: Edit の道具は書き換えた箇所の前後を返すので、書き換えさせると値が見えるため
export const SECRET_ENV_FILE_DENY_RULES = ["Read(//**/.env*.local)", "Edit(//**/.env*.local)"];

/** Agent SDK の settings（--settings の層）に渡す、権限の設定のうち banto が使うもの。 */
export type PermissionSettings = {
  permissions: {
    deny: string[];
    allow?: string[];
    blockReadsOutsideWorkingDirectories?: boolean;
    blockFileToolReadsOutsideWorkingDirectories?: boolean;
    blockWritesOutsideWorkingDirectories?: boolean;
    blockReadsExemptPaths?: string[];
  };
};

/** セッションに渡す settings。権限の設定に、Bash の sandbox を使うときはその設定を添える（ADR-0021）。 */
export type SessionSettings = PermissionSettings & { sandbox?: BashSandboxSettings };

export type WorkerFileAccessOptions = { reposRoot: string; home: string };

/**
 * 手代のファイルの道具の届く範囲（ADR-0019）。
 * 書き込みは作業ディレクトリ（スレッドの worktree）の中だけ、読み込みはそれに加えて主人の作業場所の中だけにする。
 * Bash が sandbox の外で動くときは、cat や head のように Claude Code が読み解ける形の Bash も縛る。残りの抜け道は ADR-0019 に書いた。
 * Bash が sandbox の中で動くときは、Bash の読み込みを縛らない（ADR-0024）。
 */
export function workerPermissionSettings({
  reposRoot,
  home,
  bashSandboxed,
}: WorkerFileAccessOptions & { bashSandboxed: boolean }): PermissionSettings {
  // skill と plugin の置き場所を読めるようにする理由: skill の本文が添えたファイルを Read で開くよう指示するため。
  // ~/.claude ごと許さない理由: ログインの資格情報（.credentials.json）が同じ場所にあるため
  const readable = [resolve(reposRoot), join(resolve(home), ".claude", "skills"), join(resolve(home), ".claude", "plugins")];
  return {
    permissions: {
      deny: SECRET_ENV_FILE_DENY_RULES,
      // allow も付ける理由: blockReadsExemptPaths は読める場所を広げるだけで、その場所を名指すシェルのコマンドは
      // allow ルールが無いと尋ねる側に回り、主人のカードが増えるため
      allow: readable.map((path) => `Read(/${path}/**)`),
      // sandbox の中では blockReadsOutsideWorkingDirectories を使わない理由: これはシェルのコマンドも縛り、触るパスを
      // 読み解けない Bash（heredoc、subshell、sed のスクリプトなど）を分類器に回さず必ず主人に尋ねるため。
      // sandbox が OS のレベルで Bash の読み書きを止めるので、Bash の可否は分類器に任せ、ファイルの道具だけを縛る
      ...(bashSandboxed ? { blockFileToolReadsOutsideWorkingDirectories: true } : { blockReadsOutsideWorkingDirectories: true }),
      blockWritesOutsideWorkingDirectories: true,
      blockReadsExemptPaths: readable,
    },
  };
}

/**
 * 番頭に書き換えさせない banto の置き場所。
 * stateDir は banto が状態ファイルを置く根（BANTO_STATE_DIR に従う）、supervisorDir は監督役の置き場所（ADR-0017）、
 * installDir は unit が bun とリリースを起こす根（unit と install.sh と同じく XDG_STATE_HOME から決まり、BANTO_STATE_DIR に従わない）、
 * configDir は unit が読む env ファイルの置き場所、unitsDirs は systemd のユーザー unit・drop-in・ユーザーマネージャの環境を探す場所。
 * reposRoot は主人の checkout の根（<reposRoot>/<org>/<repo>）、mainCwd は番頭の作業ディレクトリ、home と configHome（XDG_CONFIG_HOME）は
 * Claude Code と git が設定を読む場所
 */
export type MainStateLocations = {
  stateDir: string;
  supervisorDir: string;
  installDir: string;
  configDir: string;
  unitsDirs: string[];
  reposRoot: string;
  mainCwd: string;
  home: string;
  configHome: string;
};

/**
 * 番頭のファイルの道具の範囲。.env*.local を読ませないことと、banto の状態ファイルを書き換えさせないことを足す（ADR-0028）。
 * 読む範囲を絞らない理由: 番頭は手代のブランチや PR を読んで確かめ、レビューするため。
 * 書き込みをそれ以上絞らない理由: 番頭は役割の文で、画像の置き場と人格ファイルの置き場のほかは何も書き換えない役と決めてあるため（ADR-0019、ADR-0023、ADR-0029）。
 * 画像の置き場に Edit の allow を付けない理由: allow のルールはパスの名前で当たるので、置き場の中に symlink を置かれると、
 * その先（置き場の外）への書き込みまで主人に尋ねずに通しうるため。置き場は番頭の作業ディレクトリの下にあり、
 * auto の分類器が通すかどうかを決める。決めきれないときだけ主人のカードが出る
 */
export function mainPermissionSettings(locations: MainStateLocations): PermissionSettings {
  // env ファイルの置き場を読ませない理由: Slack のトークンがあり、.env*.local の名前でないので既存のルールに当たらないため。
  // Bash の sandbox の denyRead は Bash にしか効かず、Read の道具は権限のルールで決まる
  // %h の場所も並べる理由: unit は env ファイルを %h/.config/banto から読むので、XDG_CONFIG_HOME を既定以外にすると configDir とずれるため
  const secretConfigs = [...new Set([resolve(locations.configDir), resolve(locations.home, ".config", "banto")])].map((dir) => `Read(/${dir}/**)`);
  // /proc を読ませない理由: banto 本体の /proc/<pid>/environ に、unit が env ファイルから入れたトークンがあるため
  return { permissions: { deny: [...SECRET_ENV_FILE_DENY_RULES, ...secretConfigs, "Read(//proc/**)", ...stateWriteDenyRules(locations)] } };
}

/**
 * state の直下の JSON（手代の対応表、run の記録、番頭の状態など）と、監督役・リリース・unit・レビューの材料・手代の worktree の置き場への書き込みを拒む。
 * 番頭は外から届く文（手代の報告など）を読むので、誘導されて continue の印や再開の記録を書き換えないようにするため。
 * state を丸ごと（stateDir/**）止めない理由: 番頭の作業ディレクトリ（stateDir/main、画像の置き場を含む）も止まるため。
 * 直下の JSON を `*.json` で当てる理由: `*` は `/` をまたがないので、main/ の下の JSON には当たらない（ADR-0028 で確かめた）。
 * 同梱の CLI（0.3.347）では Write の道具を止めるのは Edit のルールで、Write(...) のルールは効かなかった
 * （test/worker/main-state-deny.sdk.test.ts）。それでも Write を並べる理由: 版が上がって Write の名前で当たるようになっても止まるようにするため。
 * Bash からの書き込みは止められない。Bash の sandbox が書き込みを作業ディレクトリに限るときだけ、全体で守られる
 */
function stateWriteDenyRules({ stateDir, supervisorDir, installDir, configDir, unitsDirs, reposRoot, mainCwd, home, configHome }: MainStateLocations): string[] {
  const state = resolve(stateDir);
  const install = resolve(installDir);
  const targets = [
    `${state}/*.json`,
    `${state}/*.json.tmp`,
    `${resolve(supervisorDir)}/**`,
    `${state}/source.git/**`,
    // state と unit の根の両方を挙げる理由: BANTO_STATE_DIR を変えると、監督役が書くリリースと unit が起こすものの場所がずれうるため
    ...[state, install].flatMap((root) => [`${root}/releases/**`, `${root}/current/**`, `${root}/tools/**`]),
    // レビュー役の材料の元と使い捨ての checkout。書き換えられると、レビュー役が見る差分を偽れるため
    `${state}/review-mirrors/**`,
    `${state}/reviews/**`,
    // 手代の worktree。番頭は手代の作業を読んで確かめる役で、書き換えると手代の PR に番頭の手が入るため
    `${state}/worktrees/**`,
    // 秘匿値でない設定のファイル（ADR-0033）。読むのは許す。書くのは、主人のカードを通る change_settings の道具だけにするため
    `${state}/settings/**`,
    // unit・drop-in・env ファイル・bun を書き換えられると、次の再起動で banto や監督役の代わりに別のものを、別の設定で動かせるため
    ...unitsDirs.map((dir) => `${resolve(dir)}/**`),
    `${resolve(configDir)}/**`,
    // banto や Claude Code が sandbox の外で読んで実行に使う設定。書き換えられると、次に git や番頭・手代のセッションが動くとき、
    // sandbox の外で別のものを動かせるため。checkout の .git は Bash の sandbox でも書かせないが、ファイルの道具はそれとは別に止める
    `${resolve(reposRoot)}/*/*/.git/**`,
    // 主人がその checkout で Claude Code を開いたり、direnv の入ったシェルで cd したりすると、sandbox の外で動くため
    `${resolve(reposRoot)}/*/*/.claude/**`,
    `${resolve(reposRoot)}/*/*/.mcp.json`,
    `${resolve(reposRoot)}/*/*/.envrc`,
    `${resolve(mainCwd)}/.claude/**`,
    `${resolve(mainCwd)}/.mcp.json`,
    `${resolve(home)}/.claude/**`,
    `${resolve(home)}/.claude.json`,
    `${resolve(home)}/.gitconfig`,
    `${resolve(home)}/.config/git/**`,
    `${resolve(configHome)}/git/**`,
  ];
  // `//` で始める理由は SECRET_ENV_FILE_DENY_RULES と同じ（根からの絶対パスにするため）
  return [...new Set(targets)].flatMap((path) => [`Edit(/${path})`, `Write(/${path})`]);
}
