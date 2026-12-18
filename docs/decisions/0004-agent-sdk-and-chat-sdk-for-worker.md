# ADR-0004: 手代の実行を Agent SDK、会話の場を Chat SDK にする

- **Status**: Accepted（`permissionMode` の決定は [ADR-0010](0010-auto-permission-mode.md) で置き換え）
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

Phase 1 で、手代を `claude -p` の起動と Bolt の自前の adapter で動かした（M1）。次に要るのは次の 2 つで、どちらも今の構成では自前で作る部分が大きい。

- **承認**: 確認の要る操作でスレッドにボタンを出し、主人が押したときだけ進める。`claude -p` では `--permission-prompt-tool` に渡す MCP サーバーを自作し、別プロセスで待った結果を router に戻す必要がある
- **途中経過**: 手代が何を考え、どのツールを使っているかを、終わるまで黙らずにスレッドへ出す。`stream-json` を解釈し、Slack の表示に変換する必要がある

ADR-0002 では Agent SDK を「API key での認証が前提になり、サブスクリプションの枠で動かせない」として採らなかった。この前提は今は成り立たない。

- Anthropic のサポート記事は、Agent SDK と `claude -p` を同じ扱いにしており、どちらも claude.ai のログインで使えばサブスクリプションの使用量の枠から引かれるとしている
- 禁止されているのは、他人に claude.ai のログインや枠を使わせる製品を作ること。banto は作者ひとりが自分のログインで使う（charter の想定ユーザー）

Slack の側では、AI の途中経過を見せる仕組み（`chat.startStream` の `task_update`、Thinking Steps）が入り、Vercel の Chat SDK がスレッド・ボタン・ストリーミング・途中経過の表示を、会話の場に依らない形で扱えるようになっている。

## Decision

- **手代の実行は Claude Agent SDK にする**。承認は `canUseTool` で受けて、主人がボタンを押すまで待つ。途中経過は SDK が返すメッセージ（tool_use など）から取る
- **会話の場は Chat SDK（`chat` と `@chat-adapter/slack`）にする**。スレッドへの投稿、ストリーミング、承認のボタン、途中経過のタスク表示を任せる
- **banto の中核は残す**。送り手の判定、スレッドとセッションの対応、スレッド単位の直列化と同時実行数の上限は、どちらのライブラリも持っていない banto 固有の部分として自前で持つ
- サブスクリプションの枠で動くことは譲れない条件とし、手代の環境から API の認証情報を除き、spike で SDK の結果の `apiKeySource` が `"none"` であることを確かめる

ADR-0002 の構成（番頭は Channels、手代はスレッドごとのセッション）は変えない。変えるのは、手代のセッションを動かす手段と、会話の場との接続の手段だけ。

## Alternatives Considered

- **`claude -p` のまま、承認を `--permission-prompt-tool` の MCP サーバーで作る**: 動くが、承認待ちを別プロセスで扱う仕組みと、`stream-json` から途中経過を組み立てる部分を自前で持つことになる。課金の扱いは Agent SDK と同じなので、こちらを選ぶ利点が無い
- **Mastra**: Slack の承認カードと途中経過の表示を持つが、承認の対象は Mastra 自身が回すエージェントのツールで、Claude Code の組み込みツールの承認がつながるか確認できなかった。エージェントの実行基盤ごと抱えることになり、Claude Code を中心に置く banto には重い
- **既存の Claude Code と Slack の橋渡し OSS（slack-claude-bridge、beckon など）**: 1 スレッド = 1 セッションと承認ボタンは揃っているが、番頭と手代を分ける構成ではない。実装の参考にとどめる
- **Bolt のまま自前の adapter を育てる**: 途中経過の表示やストリーミングを Slack の API に合わせて自分で追うことになる。Chat SDK なら、会話の場の固有の部分を adapter に閉じ込める方針（CLAUDE.md）にも沿う

## spike で確かめたこと

手代用チャンネルで、Agent SDK と Chat SDK（Socket Mode）をつないだ使い捨ての実装を動かした。

- 結果の `system/init` の `apiKeySource` が `"none"`（claude.ai のログインで動いている）
- `permissionMode: "default"` を明示すると、確認の要る操作で `canUseTool` が呼ばれる。省くと `auto` になりうり、分類器が承認してしまうので、明示は必須
- ツール呼び出しを `task_update` で流すと、Slack のスレッドにタスクとして表示される
- 承認のカードを出して待ち、主人が押したボタンの `user.userId` を確かめてから `canUseTool` を返すと、そこから続きが動く
- `resume` で同じセッションの続きを動かせる

本実装で扱うこと:

- 判断のあとはカードのボタンを消し、誰がどう判断したかを残す（二重の操作を防ぎ、記録にする）
- Chat SDK の購読（subscribe）は使わない。状態がメモリにあり再起動で失われるため。すべての投稿を受けて、始めるか続けるかは banto の対応表で決める
- 手代に読ませる設定を `settingSources` で絞る（主人のユーザー設定の hook や出力スタイルが手代に効いていた）
- Chat SDK の Slack adapter は投稿者の情報を引くのに `users:read` を使う

## Consequences

### Positive

- 承認待ちが同じプロセスの Promise 1 つで済み、承認の状態遷移を中核の純粋な関数としてテストしやすい
- 途中経過を出せるので、主人が手代の様子を見て割り込める
- Slack 固有の扱い（投稿の分割、スレッド ID の翻訳など）の自前の実装を減らせる

### Negative

- 依存が増える（Agent SDK、Chat SDK とその Slack adapter）。どちらも変化が速い
- Slack には推論の中身（thinking）を出す型が無く、出せるのは「考え中」の表示とツールの進み具合まで
- Slack のストリームは 1 本 10 分までなので、長い仕事では張り直しが要る
- Anthropic のサブスクリプションの扱いが変わると、手代の動かし方を見直すことになる（`claude -p` でも同じ影響を受ける）

### Neutral

- M1 で作った `claude -p` の起動と Bolt の adapter は置き換える。中核とそのテストはそのまま使う

## References

- [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
- [Claude Code: Authentication](https://code.claude.com/docs/en/authentication)
- [Agent SDK: Handling user input and approvals](https://code.claude.com/docs/en/agent-sdk/user-input)
- [Chat SDK: Streaming](https://chat-sdk.dev/docs/streaming)
- [Slack: chat.startStream](https://docs.slack.dev/reference/methods/chat.startStream/)
