# ADR-0019: 手代のファイルの届く範囲を Claude Code の権限設定で絞り、.env*.local の値を見せない

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

手代は主人の権限で動き、主人のリポジトリ・worktree・`~/.claude` を読み書きできる（architecture.md の「セキュリティ」）。手代は #worker から届いたテキストで動くので、誘導されると、自分の worktree の外を書き換えたり、`.env.local` などの秘匿値を読んで外へ出したりする経路になる。

主人の要望は次のとおり。

- 手代は自分の worktree の中は自由に書き込んでよい。外への書き込みは許さない
- 読み込みは、worktree に加えて主人の作業場所（`BANTO_WORKER_REPOS_ROOT`。リポジトリの checkout が並ぶ場所）の中だけ
- `.env*.local`（`.env.local`、`.env.development.local` など）は読めないようにする。ただし、どんな key があり、値が空でないかは確かめられるようにする

systemd の sandbox（`ProtectSystem` など）は、主人が重すぎると判断して使わない。

Claude Code の権限設定（Agent SDK 0.3.347 / Claude Code 2.1.352）で何が止まるかを、使い捨てのディレクトリで `claude -p` と Agent SDK を動かして確かめた。

| 操作 | 権限設定だけ | bash sandbox も有効 |
|------|-------------|---------------------|
| Read / Write / Edit の道具で worktree の外 | 止まる | 止まる |
| Read の道具で `.env*.local` | 止まる | 止まる |
| Bash の `cat .env.local`・`head .env.local` | 止まる | 止まる |
| Bash の `python3 -c "open('.env.local')"`、`grep -r` | 通る | 通る（glob の deny は sandbox に効かない） |
| Bash の `cat <外のファイル>` | 通る（分類器が通す） | 指定した場所は止まる |
| Bash の `echo > <外のファイル>` | 通る | 止まる |
| Bash の `curl https://github.com` | 通る | 止まる（許可リストが空から始まる） |

## Decision

手代と番頭の Agent SDK の `settings`（`--settings` の層）に権限設定を渡す。主人の `~/.claude/settings.json` とリポジトリの `.claude/settings.json` は書き換えない。組み立ては `src/worker/file-access.ts`。

**手代**

- `permissions.blockWritesOutsideWorkingDirectories: true` — Write / Edit / NotebookEdit は作業ディレクトリ（スレッドの worktree）の中だけ
- `permissions.blockReadsOutsideWorkingDirectories: true` と `blockReadsExemptPaths` — Read / Grep / Glob は worktree と、次の場所だけ
  - `BANTO_WORKER_REPOS_ROOT`（主人の作業場所）
  - `~/.claude/skills` と `~/.claude/plugins`（skill の本文が、添えたファイルを Read で開くよう指示するため。`~/.claude` ごとにしないのは、ログインの資格情報が同じ場所にあるため）
- 同じ場所に `Read(//<path>/**)` の allow ルールも付ける。exempt だけでは、その場所を名指すシェルのコマンドが尋ねる側に回り、主人のカードが増えるため
- `permissions.deny` に `Read(//**/.env*.local)` と `Edit(//**/.env*.local)`。Edit も拒むのは、Edit の道具が書き換えた箇所の前後を返すため
- 道具 `mcp__banto__env_keys` を足す。`.env*.local` の key の一覧と、それぞれの値が空かどうかだけを返す。値も、値の長さや先頭も返さない。読めるのは worktree と、その元の checkout の中のファイルだけで、リンクは行き先で確かめる。値を返さないので `allowedTools` に入れて尋ねずに使わせる
- 手代の役割の文に、届く範囲と、断られた操作を Bash のスクリプトで回り込まないことを書く

**番頭**

- `.env*.local` の deny ルールだけを渡す。番頭は手代の報告など外から届く文も読むので、値を読めると漏らす経路になる
- 読み書きの範囲は絞らない。番頭は手代のブランチや PR を読んで確かめ、レビューするので、作業ディレクトリ（banto の状態の置き場所）だけでは役目を果たせない。書き換えをしない役であることは役割の文で決めてある

**Bash の残りの抜け道は塞がない**（今は bash sandbox を入れない。のちに [ADR-0021](0021-bash-sandbox-per-session.md) で、`BANTO_BASH_SANDBOX=on` のときに塞ぐようにした）。上の表のとおり、権限設定では次が通る。

- `python3` や `bun` などのスクリプト、`grep -r`、`cp` などで `.env*.local` を読む
- worktree の外のファイルを読む・書く（`echo >`、`sed -i`、`git -C <外>` など）

これらは auto の分類器と、手代の役割の文に頼る。分類器が決めきれない操作は、これまでどおり主人のカードになる（ADR-0010）。

## Alternatives Considered

- **systemd の sandbox**: 主人が重すぎると判断した
- **Claude Code の bash sandbox（bubblewrap）を有効にする**: Bash の外への書き込みは本当に止まる。ただし、ホストに bubblewrap と socat を入れる必要がある（NixOS の設定は別リポジトリ）。ネットワークの許可リストが空から始まり、`gh`・`git push`・`bun install` の行き先を並べて持ち続ける必要がある。`.env*.local` の glob の deny は sandbox に効かず、実際のパスを run の始めに並べる必要もある。今回は見送り、要るようになったら次の段で検討する（[ADR-0021](0021-bash-sandbox-per-session.md) で入れた）
- **PreToolUse フックで Bash のコマンド文字列を調べて断る**: `python3 -c "open('.env.local')"` のような直書きは止まるが、文字列を組み立てれば抜けられる。気休めにしかならず、誤って断る操作も増えるので入れない
- **権限を PreToolUse フック（SDK の `hooks`）だけで実装する**: ファイルの道具の範囲は Claude Code の設定が同じことをし、Bash の一部（`cat` など）や Grep / Glob にも効く。自前で書き直す理由が無い
- **env_keys をスクリプトにする**: Bash で動かすと、手代が同じ権限で中身も読めてしまう。banto のプロセスで動く MCP の道具なら、返す形を banto が決められる

## Consequences

### Positive

- 手代のファイルの道具は、worktree の外を書き換えられず、主人の作業場所の外を読めない
- `.env*.local` は Read と、`cat` や `head` のような読み解ける形の Bash では読めない。key の確認は値を見せずにできる
- 主人の設定ファイルに手を入れずに済み、banto の外の Claude Code の使い方は変わらない

### Negative

- Bash を使えば、`.env*.local` も worktree の外も読み書きできる。守りは分類器と役割の文で、境界ではない
- 手代の Read / Grep / Glob で `/tmp` や `/nix/store` などを読めなくなる。要るときは Bash になり、分類器が決めきれなければ主人のカードになる
- 権限設定のキー（`blockReadsOutsideWorkingDirectories` など）は Claude Code の設定に頼っており、版が変わると効き方が変わりうる

### Neutral

- 承認の流れ（ADR-0010）は変わらない

## References

- [ADR-0005: 手代はスレッドごとに、指定したリポジトリの worktree で動く](0005-worker-runs-in-per-thread-worktree.md)
- [ADR-0010: 番頭と手代の承認を auto モードにし、デプロイだけは道具の中で主人に尋ねる](0010-auto-permission-mode.md)
- [ADR-0021: Bash を Claude Code の sandbox（bubblewrap）で動かし、番頭と手代に別々の設定を渡す](0021-bash-sandbox-per-session.md)
- Claude Code の権限設定と sandbox: https://code.claude.com/docs/en/permissions 、https://code.claude.com/docs/en/sandboxing
