# ADR-0021: Bash を Claude Code の sandbox（bubblewrap）で動かし、番頭と手代に別々の設定を渡す

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

ADR-0019 で手代のファイルの道具の範囲を絞り、`.env*.local` を Read / Edit できないようにした。Bash には抜け道が残った。`python3` や `grep -r` で `.env*.local` を読めるし、worktree の外も読み書きできる。

主人の条件は次のとおり。

- 番頭と手代で権限を分ける。systemd の sandbox は使わない。番頭と手代は同じプロセスで動くので、プロセスの単位では分けられないため
- ホストの準備（bubblewrap と socat の導入。NixOS の設定は別リポジトリ）ができるまで、banto を止めない

Claude Code（Agent SDK 0.3.347 に同梱の版）の bash sandbox を、このマシンで nix store の bubblewrap 0.12.0 と socat 1.8.1.3 を PATH に足して確かめた。分かったことは次のとおり。

- sandbox はセッションごとの `settings.sandbox` で渡せる。番頭と手代で別々の設定にできる
- 既定で書けるのは、作業ディレクトリと一時の場所（`$TMPDIR`。中では `/tmp/claude-<uid>`）だけ
- Linux では `denyRead` の glob が末尾の `/**` しか効かない。`Read(//**/.env*.local)` の deny は sandbox では何も隠さない
- sandbox はコマンドのたびに作り直される。`denyRead` に載せたパスは、その時点で無くても、あとでできれば次のコマンドから読めなくなる
- 動いているセッションの sandbox の設定を、`Query.applyFlagSettings` で差し替えられる。差し替えた次のコマンドから効く
- 許可リストに無いホストへの接続は止まる。auto モードでは、そのコマンドだけ足すホストをモデルが申告し、分類器が審査する
- Unix ソケットは seccomp で止まる。`nix` のコマンドは nix-daemon に繋げず動かない
- `allowUnsandboxedCommands` を `false` にしないと、`dangerouslyDisableSandbox` で sandbox の外で再試行できる

## Decision

`BANTO_BASH_SANDBOX=on` のときだけ、番頭と手代の Bash を sandbox で動かす。既定は off で、今までどおり動く。組み立ては `src/worker/bash-sandbox.ts`。

**番頭と手代で共通**

- `enabled: true`、`failIfUnavailable: true`（sandbox を作れなければ Claude Code が動き出さない）、`allowUnsandboxedCommands: false`（sandbox の外で再試行させない）
- ネットワークの許可ドメインの既定は `github.com`、`api.github.com`、`codeload.github.com`、`*.githubusercontent.com`、`registry.npmjs.org`。主人は `BANTO_MAIN_BASH_SANDBOX_DOMAINS` と `BANTO_WORKER_BASH_SANDBOX_DOMAINS`（カンマ区切り）で足せる
  - Anthropic の API は入れない。Claude Code 本体は sandbox の外で動き、Bash から API を呼ぶ用事は無い
  - nix のキャッシュは入れない。sandbox の中では nix が動かない
- `.env*.local` は、実際のパスを `denyRead` に並べる。走査では `node_modules` と `.git` の中を飛ばす（数が多く、`.env*.local` を置く場所ではないため）。そのほかの `.` で始まるディレクトリ（`.devcontainer` など）は、担当が読めるので探す。見つけたファイルに加えて、走査の根と `.env` で始まるファイルのあるディレクトリに、よく作られる名前（`.env.local`、`.env.development.local`、`.env.test.local`、`.env.production.local`）を、まだ無くても並べる。あとでできたファイルも次のコマンドから隠すため
- 起動時に `bwrap` と `socat` が PATH にあるかを確かめる。無ければ、足りないコマンドと、off に戻す方法を書いたエラーで起動をやめる。設定を組み立てられないとき（走査の失敗など）も、sandbox なしでは動かさず、番頭のセッションや手代の run を失敗にする

**手代**（run を始めるたびに組み立てる）

- 書き込み: worktree と一時の場所に加えて、元の checkout の `.git`（commit・fetch・worktree の管理が書き込むため）と `~/.bun/install/cache`
- 読み込み: ホームの下は隠し、次の場所だけ見せる。ホームの外（`/nix/store`、`/etc` など）は、コマンドを動かすのに要るので読めるまま
  - 主人の作業場所（`BANTO_WORKER_REPOS_ROOT`）、この run の worktree、`~/.claude/skills`・`~/.claude/plugins`（ADR-0019 とそろえる）
  - `~/.gitconfig`、`~/.config/git`、`~/.config/gh`（commit の名前と、push や gh の認証のため）、`~/.bun`
  - banto の PATH のうちホームの下の場所。途中に symlink があれば、その symlink を置いたディレクトリ（banto の bun は `~/.local/state/banto/tools/bun` から `/nix/store` へのリンク）
  - 主人が `BANTO_WORKER_BASH_SANDBOX_READ_PATHS`（絶対パスのカンマ区切り）で足した場所
- `.env*.local` は worktree、元の checkout、主人の作業場所（`BANTO_WORKER_REPOS_ROOT`）全体、主人が足した読み込み先から探す。作業場所ごと読めるので、ほかのリポジトリの checkout の `.env*.local` も隠すため。Slack の返信で run が始まるたびに探し直す

**番頭**（セッションを始めるときに組み立て、投稿を渡すたびに組み立て直して `applyFlagSettings` で差し替える）

- 書き込み: 作業ディレクトリと一時の場所に加えて、主人の作業場所の checkout の `.git`（`<reposRoot>/<org>/<repo>/.git`）と `~/.bun/install/cache`。PR を確かめるとき、checkout で fetch し、`mktemp -d` の場所に worktree を切って `bun install` と `bun test` を動かすため。checkout の作業ツリーは書けないので、`git pull` や `git switch` はできない
- 読み込み: 広いまま。`.env*.local` と、banto の env ファイルの置き場所（`~/.config/banto`。Slack のトークンがあり、`.env*.local` の名前ではない）だけを隠す
- `.env*.local` は、主人の作業場所、手代の worktree の置き場所、banto のリリースの中から探す。番頭のセッションは長く続き、そのあいだに手代の worktree が切られて `.env.local` が写されるので、投稿を渡すたびに探し直す
- 番頭の役割の文に、レビューの一時の worktree を `mktemp -d` に切ること、checkout の作業ツリーを書き換えないことを書く

**主人の NixOS 設定に足すもの**（別リポジトリ。手順は [deploy/README.md](../../deploy/README.md)）

- `environment.systemPackages` に `pkgs.bubblewrap` と `pkgs.socat`（`banto.service` の PATH の `/run/current-system/sw/bin` に入る）
- user namespace を止めていないこと（`security.allowUserNamespaces` は既定で true。nix store の bwrap は setuid なしでこれを使う）
- 入れたら `~/.config/banto/env` に `BANTO_BASH_SANDBOX=on` を書いて再起動する

## Alternatives Considered

- **systemd の sandbox**: 番頭と手代が同じプロセスで動くので、権限を分けられない。主人の必須条件を満たさない
- **既定で有効にする**: ホストに bubblewrap が入るまで、番頭も手代も動かなくなる
- **bubblewrap が無いときは sandbox なしで動き続ける**: 主人が有効にしたのに、気づかないまま守りが外れる。起動をやめて理由をログに残すほうを選んだ。デプロイで起きたときは、監督役が起動しなかったことと起動後のログを #main に出す
- **`.env*.local` の glob をそのまま使う**: Linux の sandbox では効かない
- **番頭の `.env*.local` を、手代の worktree の置き場所ごと隠して済ませる**: 番頭が手代の作業を手元で確かめられなくなる。投稿のたびに探し直すほうが、見せる範囲を狭くせずに済む
- **ネットワークを許可リストの外は一律に断る（`strictAllowlist`）**: 足りないホストのたびに主人が env を書き換えて再起動することになる。auto の分類器がコマンドごとに審査する今の形のほうが、ADR-0010 の承認の流れとそろう
- **Unix ソケットを許す（`allowAllUnixSockets`）**: nix は動くようになるが、systemd のユーザーのバス（`systemd-run --user` など）にも届き、sandbox の外でコマンドを動かせてしまう

## Consequences

### Positive

- 有効にすると、Bash でも `.env*.local` と banto の env ファイルを読めない。手代は worktree の外に書けず、ホームの下では作業場所の外を読めない
- 番頭も、主人の checkout の作業ツリーや設定ファイルを Bash で書き換えられない
- 既定は今までどおりなので、ホストの準備の前に入れても何も変わらない

### Negative

- 1 つのコマンドの中で作ったファイルは、そのコマンドの中では読める（`vercel env pull && cat .env.local` のような形）。次のコマンドからは隠れる
- よく作られる名前でない `.env*.local` を、走査していないディレクトリに run の途中で作ると、次の run（番頭なら次の投稿）まで隠れない
- 手代は元の checkout の `.git` に書けるので、checkout のブランチの ref を動かせる。Claude Code の文書では、`.git/config` と `.git/hooks` への書き込みは止まるとある
- `~/.bun/install/cache` に書けるので、キャッシュを汚して、主人が sandbox の外で動かす `bun install` に影響させる余地がある
- `~/.config/gh` を読めるので、GitHub のトークンを許可したホスト（github.com）へ送る余地は残る。push と gh に要るので塞がない
- sandbox の中では `nix` のコマンドが動かない。flake の devShell に頼るリポジトリでは、手代が道具を揃えられないことがある
- 同じ理由で、番頭の Bash からは `systemctl` が D-Bus に繋げず、SSH の URL への `git` も通らない（外へは proxy を通る HTTP(S) しか出られず、ssh-agent のソケットにも繋げない）。deploy と nixos_switch の道具が使う `systemctl` / `journalctl` / `git ls-remote` は banto の本体のプロセスが呼ぶので sandbox の外で動くが、番頭が道具の前に自分で打つ `git ls-remote` は sandbox の中で動く。そのため `BANTO_NIXOS_REPO` は HTTPS の URL にしておく
- 許可リストの外のホストは、分類器が通せば届く。ネットワークの守りは境界ではなく、分類器に頼る部分が残る

### Neutral

- 承認の流れ（ADR-0010）は変わらない。sandbox に断られた操作は、主人のカードにならずにエラーとして返る
- sandbox の設定のキーは Claude Code の版に頼る。版を上げたら、この ADR の確かめ方で効き方を見直す

## References

- [ADR-0010: 番頭と手代の承認を auto モードにし、デプロイだけは道具の中で主人に尋ねる](0010-auto-permission-mode.md)
- [ADR-0019: 手代のファイルの届く範囲を Claude Code の権限設定で絞り、.env*.local の値を見せない](0019-limit-file-access-with-claude-code-permissions.md)
- Claude Code の sandbox: https://code.claude.com/docs/en/sandboxing 、https://code.claude.com/docs/en/settings-reference
