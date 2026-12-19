# ADR-0024: Bash が sandbox の中で動くとき、手代の Bash の可否をパスの読み解きではなく分類器に任せる

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 主人

## Context

主人のところに、手代の Bash の承認待ちが多く届いている。止まっているのは、手代が自分の worktree の中のファイルを python のヒアドキュメントで書き換えるような Bash がほとんどだった。

原因は、手代に渡している `permissions.blockReadsOutsideWorkingDirectories`（[ADR-0019](0019-limit-file-access-with-claude-code-permissions.md)）にある。Agent SDK 0.3.347（Claude Code 2.1.347）の型定義と本体の文言では、この設定は次のように働く。

- ファイルの道具（Read / Grep / Glob / LSP）の読み込みを作業ディレクトリの中に限るだけでなく、シェルのコマンドも縛る。作業ディレクトリの外のパスを名指すコマンドは、どのモードでも尋ねる側に回る
- 触るパスを読み解けないコマンドも、どのモードでも尋ねる側に回る。分類器には回らない。本体の文言にある例は、標準入力に渡すコード（`python3 - <<EOF`）、subshell、許可リストにない sed のスクリプト、実行時に決まるパスへのリダイレクト、`cd` の重なり
- `blockWritesOutsideWorkingDirectories` は「シェルのコマンドは縛らない」と型定義にあり、承認待ちの原因ではない

`BANTO_BASH_SANDBOX=on`（[ADR-0021](0021-bash-sandbox-per-session.md)）のときは、手代の Bash は bubblewrap の中で動く。worktree の外への書き込みと、ホームの下の許していない場所・`.env*.local` の読み込みは、OS のレベルで止まる。Bash にパスで止める仕組みを重ねても守りは増えず、主人のカードだけが増える。

本体には、ファイルの道具だけを縛る `permissions.blockFileToolReadsOutsideWorkingDirectories` がある。本体の文言では、これは Claude Code を起動するプログラムが `--settings` で渡したときだけ効き、設定ファイルでは `blockReadsOutsideWorkingDirectories`（シェルのコマンドも縛る）を使うよう案内している。Agent SDK の `settings` は `--settings` と同じ層に載る。

## Decision

手代の権限の設定（`src/worker/file-access.ts` の `workerPermissionSettings`）を、Bash が sandbox の中で動くかどうかで分ける。

- **sandbox が有効なとき**: `blockReadsOutsideWorkingDirectories` の代わりに `blockFileToolReadsOutsideWorkingDirectories: true` を渡す。ファイルの道具の読み込みは今までどおり worktree と `blockReadsExemptPaths` の場所に限り、Bash の可否は auto の分類器に任せる
- **sandbox が無効なとき（既定）**: 今までどおり `blockReadsOutsideWorkingDirectories: true`。sandbox なしで緩めると、Bash で作業場所の外を読むことを止めるものが無くなるため
- どちらでも、`blockWritesOutsideWorkingDirectories`、`blockReadsExemptPaths` と Read の allow ルール、`.env*.local` の deny ルールは変えない
- `sandbox.autoAllowBashIfSandboxed` は付けない。auto モードでは何も通さない設定で、可否は分類器が決める

番頭は `.env*.local` の deny ルールしか渡しておらず、読み書きの範囲を縛っていない。同じ原因は無いので変えない。

## Alternatives Considered

- **sandbox が有効なとき `blockReadsOutsideWorkingDirectories` を外すだけにする**: Bash は分類器に回るが、Read / Grep / Glob の範囲の制限も消える。sandbox は Bash にしか効かないので、ファイルの道具で `~/.claude` の資格情報などを読めるようになる
- **ファイルの道具の範囲を PreToolUse フックで自前に確かめる**: Claude Code の設定が同じことをするので、シンボリックリンクや大文字小文字の扱いを書き直す理由が無い
- **sandbox が無効なときも緩める**: 作業場所の外への Bash の書き込みと読み込みを止めるものが分類器だけになる。主人の要望で既定の振る舞いは変えない

## Consequences

### Positive

- sandbox が有効なとき、手代が worktree の中のファイルをスクリプトで書き換えるような Bash が、主人のカードにならず分類器で決まる
- ファイルの道具の届く範囲と `.env*.local` の守りは変わらない

### Negative

- `blockFileToolReadsOutsideWorkingDirectories` は Agent SDK の型定義に説明が無い（`workingDirectoriesExclude` の説明と本体の文言に出てくるだけ）。版が変わると名前や効き方が変わりうる。`blockReadsExemptPaths` がこの設定にも効くことも、`workingDirectoriesExclude` の説明から読み取ったもので、手代の sandbox の中からは `claude` を動かして確かめられなかった（ログインの資格情報が隠され、API に繋がらないため）
- sandbox が有効なとき、Bash で作業場所の外を読むかどうかは、sandbox が許す範囲（ホームの外の `/nix/store` や `/etc` など）では分類器だけが決める

### Neutral

- デプロイのあと、sandbox を有効にした手代で次を確かめる: (1) worktree の中で `python3 - <<'EOF' ... EOF` の Bash が主人のカードにならない、(2) Read の道具で worktree と作業場所の外（例: `~/.claude/settings.json`）が断られる、(3) Read の道具で `~/.claude/skills` の下が読める
