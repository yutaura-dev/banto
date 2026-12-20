> **Stability**: 🌊 living
> **最終更新**: 2026-12-20
> **直近の変更 ADR**: [ADR-0036](decisions/0036-main-continues-after-owner-reply.md)
>
> **呼び名**: ADR-0029 から、番頭を「チーフ」、手代を「担当」と呼ぶ。今後の文書は新しい呼び名を使う。この文書と ADR-0028 までの文書の「番頭」は「チーフ」、「手代」は「担当」と読み替える

# Architecture — banto

技術構成と設計判断。実装に追従して自由に更新する。重要な設計判断は `decisions/` に ADR として記録する。

## 全体構成

番頭（1 つの長命なセッション）と手代（スレッドごとの短命なセッション）を、会話の場（今は Slack）でつなぐ常駐プロセス群。

```
#main（主人と番頭の会話）
  主人 ⇄ 番頭: Agent SDK の長いセッション（streaming input。再起動したら resume）（ADR-0006）
     │  会話の場の出来事を、送り手を確かめて user メッセージとして押し込む
     │  仕事を投げる = delegate の道具。#worker に記録を投稿し、プロセスの中で手代を始める（ADR-0007）
     │  続けさせる = continue の道具。自分が delegate で始めたスレッドに記録を残し、同じセッションを再開する（ADR-0028）
     ▼
#worker（1 スレッド = 1 セッション）
  router（systemd で常駐）
     新しい投稿          → 先頭の [<org>/<repo>] のリポジトリで origin を fetch し、スレッド用の worktree を切って
                            Agent SDK で新しいセッション（sessionId）（ADR-0005）
     スレッドへの返信    → 同じ worktree で Agent SDK を再開（resume）。片付けられていたら、同じ場所にブランチから作り直す
     背景の仕事          → 使わせない（run_in_background を消す変数と、Monitor・cron などを外す）。残したままターンを終えたら done にしない（ADR-0027）
     片付け（1 時間ごと） → 動きの無いスレッドの worktree を消す。ブランチと未コミットの変更がある worktree は残す（ADR-0015）
     起動したとき        → banto が止まって途中で切れた run を、同じセッションで続きから再開する。1 回まで（ADR-0018）
     途中経過            → 考え中・使っている道具を、スレッドの返信にカードとして流す（ADR-0013）
     承認                → スレッドにボタンを出し、主人が押したときだけ許可（canUseTool）
     │  番頭が頼んだ手代の「完了」「承認待ちの知らせ」「相談」だけを、プロセスの中で番頭に届ける（承認は主人のボタンだけ）
     ▼
  番頭が自分で返すか、#main で主人に相談する
```

詳しい理由は [ADR-0002](decisions/0002-main-and-worker-architecture.md) と [ADR-0006](decisions/0006-main-runs-as-long-lived-agent-sdk-session.md)。

## 技術スタック

| 領域 | 採用技術 | 採用理由 / 関連 ADR |
|------|----------|---------------------|
| 言語 / ランタイム | TypeScript on Bun | [ADR-0003](decisions/0003-typescript-on-bun.md) |
| 会話の場 | Slack（Socket Mode）を Chat SDK（`chat`、`@chat-adapter/slack`）越しに使う | 外向きの接続だけで受け取れ、マシンにポートを開けなくてよい。会話の場の固有の扱いを adapter に任せられる（[ADR-0004](decisions/0004-agent-sdk-and-chat-sdk-for-worker.md)） |
| 頭脳と手足 | Claude Code（番頭も手代も Claude Agent SDK） | サブスクリプションの枠で動く。agent 実行基盤は自作しない（charter）。番頭も手代も、主人の user の設定（`~/.claude`）とプロジェクトの設定を読む。`permissionMode` は `auto` を明示し、分類器が決めきれない操作だけを主人にカードで尋ねる。デプロイだけは道具の中で毎回主人に尋ねる（[ADR-0010](decisions/0010-auto-permission-mode.md)） |
| データストア | JSON ファイル。手代はスレッドと、セッションと worktree の組と最後に動いた時刻と、番頭が始めたスレッドなら依頼のリポジトリと番頭が続けた回数、前の版で主人が引き取ったか（ADR-0028、ADR-0036）の対応表（`$XDG_STATE_HOME/banto/worker-sessions.json`。壊れていたら `.corrupt-<時刻>` に退避して空で起動する）、番頭はセッション ID と #main で最後に受け取った投稿の位置（`$XDG_STATE_HOME/banto/main-state.json`。作業ディレクトリは `$XDG_STATE_HOME/banto/main`、その下の `images/` が番頭の画像の置き場で、7 日で片付ける。ADR-0023）。終わっていない手代の run（スレッド、番頭の依頼か主人の投稿か、自動で再開した回数、PR のレビューの段にいればその進み具合、手代にまだ渡っていない番頭の continue の文）は `$XDG_STATE_HOME/banto/worker-runs.json`（ADR-0018、ADR-0026）。worktree は `$XDG_STATE_HOME/banto/worktrees/<org>/<repo>/<セッション ID>`。監督役とのやりとりは、起動できたことを知らせる `ready.json` と、デプロイの結果の `deploy-result.json`（どちらも `$XDG_STATE_HOME/banto/`） | 件数が少なく、検索も要らないため。一時ファイルへ書いて rename し、途中で落ちても壊れないようにしている。番頭のファイルの道具からは書き換えられない（ADR-0028） |
| ホスティング | 作者の NixOS マシン（systemd のユーザー unit。M4 で NixOS module に移す） | [ADR-0009](decisions/0009-self-deploy-with-rollback.md) |
| 開発環境 | nix flake + direnv | 版を `flake.lock` で固定し、手元・worktree を揃える |

## 開発環境

| ファイル | 役割 |
|----------|------|
| `flake.nix` / `flake.lock` | Bun などのツールの固定。追加は `devShells.default` の `packages` へ |
| `.envrc` | `use flake` で devShell 有効化 + `dotenv_if_exists` で `.env` / `.env.local` 読み込み |
| `.env` | キーの一覧と説明、非秘匿の既定値。commit する |
| `.env.local` | 秘匿値と公開リポジトリに置けない値（Slack のトークン、ユーザー ID）。gitignore |
| `.worktreeinclude` | worktree 作成時にコピーする gitignore 対象ファイルの列挙 |
| `bunfig.toml` | 公開から日の浅い npm パッケージを入れない設定（供給網攻撃への対策） |

## 主要な設計判断

- [ADR-0001: アーキテクチャ判断記録方式の採用](decisions/0001-record-architecture-decisions.md)
- [ADR-0002: 番頭は Channels、手代はスレッドごとのセッションにする](decisions/0002-main-and-worker-architecture.md)
- [ADR-0003: TypeScript on Bun で実装する](decisions/0003-typescript-on-bun.md)
- [ADR-0004: 手代の実行を Agent SDK、会話の場を Chat SDK にする](decisions/0004-agent-sdk-and-chat-sdk-for-worker.md)
- [ADR-0005: 手代はスレッドごとに、指定したリポジトリの worktree で動く](decisions/0005-worker-runs-in-per-thread-worktree.md)
- [ADR-0006: 番頭も Agent SDK で、1 つの長いセッションとして動かす](decisions/0006-main-runs-as-long-lived-agent-sdk-session.md)
- [ADR-0007: 番頭と手代の受け渡しはプロセスの中で行い、会話の場には記録として残す](decisions/0007-in-process-handoff-between-main-and-worker.md)
- [ADR-0008: Slack app は番頭と手代で 1 つにする](decisions/0008-single-slack-app.md)
- [ADR-0009: banto は監督役を通して自分をデプロイし、壊れたら前のリリースに戻す](decisions/0009-self-deploy-with-rollback.md)
- [ADR-0010: 番頭と手代の承認を auto モードにし、デプロイだけは道具の中で主人に尋ねる](decisions/0010-auto-permission-mode.md)
- [ADR-0011: 手代の報告に仕込まれた指示への備えは、いまは仕組みを足さない](decisions/0011-no-extra-guard-against-injected-worker-reports.md)
- [ADR-0012: 番頭は止まらずに次へ進み、デプロイが終わったら自分から動き出す](decisions/0012-main-keeps-going.md)
- [ADR-0013: 番頭と手代が動いているあいだ、会話の場に様子を出す](decisions/0013-show-progress-while-working.md)
- [ADR-0014: 番頭と手代の投稿を、名前とアイコンで見分けられるようにする](decisions/0014-separate-names-for-main-and-worker.md)
- [ADR-0015: 動きの無いスレッドの worktree を片付け、返信が来たら作り直す](decisions/0015-sweep-idle-worker-worktrees.md)
- [ADR-0016: Slack の投稿の失敗で banto を落とさず、途中で止まった手代を番頭に知らせる](decisions/0016-survive-slack-errors-and-report-interrupted-workers.md)
- [ADR-0017: 監督役の入れ替えも、deploy の道具が主人のカードの承認を受けて行う](decisions/0017-replace-supervisor-on-owner-approval.md)
- [ADR-0018: banto が止まって途中で切れた手代を、立ち上がり直したあとに 1 回だけ自動で再開する](decisions/0018-resume-interrupted-workers-after-restart.md)
- [ADR-0019: 手代のファイルの届く範囲を Claude Code の権限設定で絞り、.env*.local の値を見せない](decisions/0019-limit-file-access-with-claude-code-permissions.md)
- [ADR-0020: 主人のカードの承認を受けて、番頭が NixOS の switch を始める](decisions/0020-nixos-switch-on-owner-approval.md)
- [ADR-0021: Bash を Claude Code の sandbox（bubblewrap）で動かし、番頭と手代に別々の設定を渡す](decisions/0021-bash-sandbox-per-session.md)
- [ADR-0022: 番頭の post / reply に Block Kit のブロックを添えられるようにし、断られたら文で送り直す](decisions/0022-main-posts-with-block-kit-layout.md)
- [ADR-0023: 番頭が作業ディレクトリの下の images/ に図を書き、Slack に画像として上げられるようにする](decisions/0023-main-posts-images.md)
- [ADR-0024: Bash が sandbox の中で動くとき、手代の Bash の可否をパスの読み解きではなく分類器に任せる](decisions/0024-worker-bash-to-classifier-when-sandboxed.md)
- [ADR-0025: 手代の PR は、主人に見せる前とマージする前に必ず webapp-review を通す](decisions/0025-webapp-review-before-showing-pr.md)
- [ADR-0026: 番頭が頼んだ手代の PR は、banto が webapp-review にかけ、直させてから番頭に渡す](decisions/0026-review-worker-pr-in-harness.md)
- [ADR-0027: 手代のセッションでは背景の仕事を使わせず、残ったまま終えた run を done にしない](decisions/0027-no-background-tasks-in-worker.md)
- [ADR-0028: 番頭が、自分の頼んだ手代のスレッドを continue で続けさせる](decisions/0028-main-continues-delegated-worker.md)
- [ADR-0029: 役の呼び名をチーフ・担当に変え、人格を状態ディレクトリのファイルで差し替える](decisions/0029-persona-files-and-new-role-names.md)
- [ADR-0030: banto 自身の PR は、動いているリリースにある banto の決まりの skill でもレビューする](decisions/0030-banto-rules-review-from-running-release.md)
- [ADR-0031: 担当に渡すターンを、主人・チーフ・banto の知らせで構造から分ける](decisions/0031-separate-turn-sources-for-worker.md)
- [ADR-0032: banto を止めるとき、担当を 1 分以内に中断して子のプロセスまで止める](decisions/0032-stop-workers-within-a-minute.md)
- [ADR-0033: 秘匿値でない設定を別のファイルに分け、チーフが主人の承認を得て変えられるようにする](decisions/0033-split-secret-and-non-secret-settings.md)
- [ADR-0035: 担当は PR を出す前に自己レビューを回さず、チーフも依頼文で頼まない](decisions/0035-no-self-review-before-worker-pr.md)
- [ADR-0036: 主人が担当のスレッドに返信したあとも、チーフが始めたスレッドはチーフが continue で続けられる](decisions/0036-main-continues-after-owner-reply.md)
- [ADR-0037: agent を一人ずつ定義で雇える形にし、基盤と agent の定義を分ける](decisions/0037-agents-defined-outside-banto.md)（Proposed）
- [ADR-0038: レビュー役に背景の仕事を使わせず、専門レビュワーの結果がそろわないレビューを通さない](decisions/0038-reviewer-waits-for-specialists.md)

## 外部依存

| 依存先 | 用途 | リスク |
|--------|------|--------|
| Slack（Socket Mode、Web API） | 会話の場。番頭の様子（plan ブロック）と、番頭が blocks を添えた post / reply、番頭の画像の投稿（`files.getUploadURLExternal` / `files.completeUploadExternal`）は Chat SDK を通さず Web API を直接呼ぶ（ADR-0013、ADR-0022、ADR-0023） | 仕様変更。Slack 依存は Chat SDK の adapter と起動時の設定に閉じ込める |
| Chat SDK | 会話の場との接続、途中経過の表示、承認のカード | 変化が速い。banto 側は `Conversation` の型の裏に隠す |
| Claude Agent SDK | 番頭と手代の実行と承認 | 変化が速い。サブスクリプションの扱いが変わると見直しが要る（起動時に `apiKeySource` を確かめ、ログイン以外なら止める） |

## 非機能要件

- **セキュリティ**（最優先）:
  - 会話の場から受け付けるのは主人の投稿だけ（ユーザー ID で判定）。番頭からの依頼は会話の場を経由せず、プロセスの中で受け渡す
  - 承認は主人だけが出せる。番頭が手代の承認を代行する経路を作らない
  - 承認の要求と、そこに含まれるツールの入力は、決められた場所（そのスレッド）以外に投稿しない
  - 常駐プロセス（`deploy/systemd/` の `banto.service` と `banto-deploy@.service`）には、systemd の sandbox の設定（`ProtectSystem`、`InaccessiblePaths`、`NoNewPrivileges` など）を入れない（主人が重すぎると判断した。番頭と手代は同じプロセスで動くので、プロセスの単位では両者の権限を分けられない。ADR-0019、ADR-0021）。どちらも主人のユーザー unit として主人の権限で動く。守りは、会話の場で受け付ける送り手の判定、手代に任せる org の許可リスト（`BANTO_WORKER_ALLOWED_ORGS`）、auto モードの分類器と主人の承認（ADR-0010）、次の Claude Code の権限設定に頼っている
  - 手代のファイルの道具（Read / Write / Edit / Grep / Glob）は、書き込みを自分の worktree の中に、読み込みを worktree と主人の作業場所（`BANTO_WORKER_REPOS_ROOT`）と `~/.claude/skills`・`~/.claude/plugins` に限る。Agent SDK の `settings` で渡し、主人の設定ファイルは書き換えない（`src/worker/file-access.ts`。ADR-0019）。sandbox が無効なときは同じ範囲で Bash も縛り、触るパスを読み解けない Bash は主人に尋ねる。sandbox が有効なときはファイルの道具だけを縛り、Bash の可否は分類器に任せる（ADR-0024）
  - 番頭が書いてよいのは画像の置き場（作業ディレクトリの下の `images/`）だけで、役割の文で伝える。置き場への書き込みに allow ルールは付けない（置き場の中の symlink を通じて外へ書けてしまうため）。`mcp__banto__post_image` は置き場の中の画像だけを上げ、外を指すパス・symlink・画像でない中身を断る（`src/main/images.ts`。ADR-0023）
  - 番頭が頼んだ手代の PR をレビューするレビュー役は、Read・Grep・Glob・Skill（webapp-review）・Agent（専門レビュワー）と構造化の結果を返す道具だけを使え、Bash も banto の MCP の道具も持たない。作業ディレクトリは、banto の state の下に PR の head を切り出した使い捨ての checkout で、読めるのはその置き場所の中だけ。差分と PR の情報は banto が `gh` と `git` で取り、読むだけのファイルとして渡す。ファイルの設定は一つも読まず（主人の hook と plugin、PR のブランチの `.claude` や CLAUDE.md を読み込まない）、webapp-review と専門レビュワーだけを写した plugin を明示で渡す（`src/worker/review-agent.ts`、`src/worker/review-workspace.ts`。ADR-0026）。banto 自身の PR には、banto が起動のときに動いているリリースから読んだ banto の決まりの skill（`review-skills/banto-review/SKILL.md`）も、別の plugin として渡す。PR の checkout や担当の worktree からは読まない（`src/worker/banto-review.ts`。ADR-0030）
  - 番頭と手代は `.env*.local` を読めない（Read と Edit の deny ルール）。手代は key の一覧と値が空かどうかだけを `mcp__banto__env_keys` で確かめられる。値は返さず、worktree と元の checkout の中のファイルに限る
  - Bash は、`BANTO_BASH_SANDBOX=on` のときだけ Claude Code の sandbox（bubblewrap）で動く。既定は off で、そのあいだは `cat` や `head` のように Claude Code が読み解ける形だけが deny ルールで止まり、`python3` や `grep -r` で `.env*.local` を読むこと、worktree の外を読み書きすることは、分類器と役割の文に頼る（ADR-0019）
  - sandbox は番頭と手代で別々の設定を Agent SDK の `settings.sandbox` で渡す（`src/worker/bash-sandbox.ts`。ADR-0021）。手代の Bash は worktree（と元の checkout の `.git`、bun のキャッシュ、一時の場所）にだけ書け、ホームの下では作業場所・worktree・skill と plugin・git と gh の設定などだけを読める。番頭の Bash は作業ディレクトリ（画像の置き場を含む）と checkout の `.git` などにだけ書け、読み込みは広いまま。どちらも `.env*.local` の実際のパス（とよく作られる名前）と、番頭は `~/.config/banto` を読めない。ネットワークは許可ドメイン（GitHub と npm のレジストリ。env で足せる）の外を、auto の分類器がコマンドごとに審査する
  - 設定は、秘匿値などを置く env ファイル（`~/.config/banto/env`。unit が読み、チーフも担当も読めない）と、秘匿値でない許可リストの鍵だけを置く設定のファイル（`<state>/settings/banto.env`。banto が起動のときに読み、両方にある鍵は設定のファイルが勝つ）に分ける。チーフは設定のファイルを読めるが、ファイルの道具では書けない。書くのは `change_settings` の道具だけで、毎回主人のカードで差分を見せて尋ね、許されたら書いて banto を立ち上げ直す（`src/settings.ts`、`src/main/settings-tool.ts`。ADR-0033）
- **可用性**: 常駐プロセスは落ちても自動で再起動する（`Restart=always`）。止めるときは動いている担当を 30 秒待ち、終わらない担当は query を中断して 15 秒待ち、最後に banto の子孫のプロセスを止める。止め終えるまでは約 50 秒が上限で、unit の `TimeoutStopSec` はそれより長い 90 秒（`src/shutdown.ts`、`src/process-tree.ts`。ADR-0032）。中断した担当は、立ち上がり直したあとに再開する（ADR-0018）。再起動しても、スレッドとセッションの対応は失わない
- **コスト**: 同時に動く手代の数に上限を設ける（`BANTO_WORKER_MAX_CONCURRENCY`。既定 3）

## テスト戦略

- Slack や Claude Code に触れない中核（スレッドとセッションの対応、送り手の判定、承認の状態遷移、手代の報告の絞り込み）を純粋な関数として切り出し、`bun test` で単体テストする
- 外部との境界（Slack、`claude` の起動）は adapter として分け、テストでは差し替える

## 監視・観測

TBD（次回更新時に決定。常駐先の既存の監視基盤で、プロセスの生死と手代の失敗を見る想定）

## デプロイ

変更はブランチから PR にし、マージは主人が決める。ただし banto 自身の PR は、番頭がレビューし、テストと typecheck が通るのを確かめたら番頭がマージしてよい。デプロイは番頭の `deploy` の道具を主人がカードで承認したときだけ行う（次の節）。監督役（`deploy/banto-deploy` と `deploy/systemd/` の unit）が変わるコミットでは、`deploy` の道具が同じカードで監督役の入れ替えも尋ね、主人が許したときだけ入れ替えてからデプロイする（[ADR-0017](decisions/0017-replace-supervisor-on-owner-approval.md)）。

ホストの NixOS の switch も、番頭の `nixos_switch` の道具を主人がカードで承認したときだけ行う。道具は主人の NixOS 設定（`BANTO_NIXOS_REPO`）の GitHub の main の先頭の sha に限り、root の `nixos-switch@<sha>.service`（ホストの側で用意し、polkit で主人に start だけを許す）を始め、終わりを見張って番頭に `<nixos-switch-report>` を渡す（[ADR-0020](decisions/0020-nixos-switch-on-owner-approval.md)）。

今は systemd のユーザー unit で動かしている。M4 で flake の `nixosModules.default` を作者の NixOS 設定から取り込む形に移す（[ADR-0009](decisions/0009-self-deploy-with-rollback.md)）。

## 常駐と自己デプロイ

本体は systemd のユーザー unit で動き、主人がボタンで承認したデプロイを監督役が検査・入れ替え・起動確認し、だめなら前のリリースに戻す（[ADR-0009](decisions/0009-self-deploy-with-rollback.md)、手順は [deploy/README.md](../deploy/README.md)）。
