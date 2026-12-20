# ADR-0038: レビュー役に背景の仕事を使わせず、専門レビュワーの結果がそろわないレビューを通さない

- **Status**: Accepted
- **Date**: 2026-12-20
- **Deciders**: 作者

## Context

banto は、チーフが頼んだ担当の PR を、レビュー役のセッションで webapp-review にかける（ADR-0026）。webapp-review は、diff に関係する専門レビュワー（authz・security・SRE など）を Agent で起動し、その結果をまとめる skill である。

レビュー役が、専門レビュワーの結果が返る前にまとめを書いて終わることがあった。PR #43・#45・#57 で起き、「問題なし」や「軽微な指摘のみ」として `passed` になった。#57 の最後のまとめは「専門レビュワー 3 つの結果は、返…」で途切れていた。同じ PR を、チーフが自分で webapp-review にかけ直すと、High と Medium の指摘が出た。

### 原因

ADR-0027（PR #41）で直した、担当の不具合と同じ根である。

- 同梱の CLI（SDK 0.3.347）の Agent の道具は、**既定で背景で動く**（`sdk-tools.d.ts` の `run_in_background` の説明: "Agents run in the background by default"）
- 担当のセッションには `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` を入れて止めていた。一方で ADR-0027 は「レビュー役は変えない」とし、レビュー役の env には入れていなかった
- レビュー役の hook は、専門レビュワーへの入力を `description`・`prompt`・`subagent_type` だけに絞っていた。`run_in_background: true` を明示する呼び出しは断れる。ただ、何も付けない呼び出しは既定どおり背景で動く
- 背景で起動した Agent の tool_result は、結果を待たずに `async_launched` で返る。レビュー役のモデルは、結果がまだ無いまままとめと構造化の結果を書き、ターンを終える
- banto は最初の `result` でレビュー役の流れを閉じる。指摘が空の構造化の結果は読めるので、そのまま `passed` になった

ADR-0027 が「レビュー役は `done` と取り違えない」とした見立ては、結果が**読めない**場合にしか当たらなかった。結果が読めて、しかも中身が欠けている場合を見落としていた。

## Decision

### 背景の仕事を作れなくする（根の対策）

- レビュー役の env に、担当と同じ `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` を入れる。banto の環境の値より後ろに置き、打ち消されないようにする。Agent は同期で動き、専門レビュワーの結果は同じターンの中で tool_result として届く
- 変数では止まらない道具（`Monitor`・`CronCreate`・`CronDelete`・`CronList`・`ScheduleWakeup`・`Workflow`）を、担当と同じく `disallowedTools` で外す
- 組み込みの道具は、許可リスト（`Options.tools`）で切る。渡すのは `Read`・`Grep`・`Glob`・`Agent`・`Skill` だけにする。`StructuredOutput` は、`outputFormat` を渡すと CLI が自分で足す（下の「CLI で確かめたこと」）。SDK を上げて道具が増えても、レビュー役には見えない。`disallowedTools` と道具の許可リストの hook は、保険として残す
- レビュー役の役割の文に、次のことを書く。結果をすべて受け取ってからまとめること。結果を返す道具は、結果がそろうまで断られること。失敗した専門レビュワーは同じ種類でやり直すこと

### まとめを、専門レビュワーの結果より先に確定させない（順序の守り）

結果のあとで数を突き合わせるだけでは足りない。レビュー役が Agent と `StructuredOutput` を同じメッセージで並べて呼ぶと、同期の Agent も最後まで走るので、起動数と完了数はそろう。それでも、まとめは結果を見ないまま書かれている。diff の中の文で、この並べ方に誘導できる。

- **不変条件**: verdict を作る道は、すべて「専門レビュワーの結果がそろってから」の守りを通る
- PreToolUse の hook で、`StructuredOutput` を受け付ける前に、結果がそろったか（下の「そろった」の定義）を確かめる。そろっていなければ deny し、理由に「専門レビュワーの結果をすべて受け取ってから返してください」と書く。モデルは断られた理由を読み、専門レビュワーの結果を待つか、失敗したものをやり直してから、もう一度呼べる
- `StructuredOutput` を受け付けたら、そのあとの専門レビュワーの起動は deny する。まとめは受け付けた時点の結果だけで書かれている。同じメッセージで `StructuredOutput` を Agent より先に並べると、あとから足した専門レビュワー（webapp-review の手順 4 の検証など）の結果は、まとめに入らないため。それでも受け付けたあとに起動したものがあれば数え（`launchedAfterConclusion`）、結果のあとの突き合わせで失敗にする
- 専門レビュワーの Agent と同じ API 応答に書かれたまとめは、通さない。そのまとめは結果を見る前に書かれている。CLI が同じ応答の Agent を最後まで動かしてから `StructuredOutput` の hook を呼ぶと、hook の時点では数がそろって見えるので、数だけでは見分けられない
  - **不変条件**: 受け付けるまとめは、どの専門レビュワーの Agent とも別の API 応答（別の `message.id`）にあり、その応答は専門レビュワーの結果を受け取ったあとに来ている。Agent は同期で動くので、別の応答はその前の応答の tool_result を受け取ってからでないと来ない
  - 見分けは、SDK のメッセージ単位でなく `message.id` 単位で行う。CLI は 1 回の応答のブロックを、同じ `message.id` の別のメッセージに分けて流すため（下の「CLI で確かめたこと」）。レビュー役（`parent_tool_use_id` が無いもの）の assistant のメッセージを流れの中で読み、Agent の tool_use があった `message.id` の集合と、`StructuredOutput` の tool_use ごとの `message.id` を覚える。どちらが先に流れても、突き合わせは判定のときに行う
  - 流れの中で先に見えていれば、hook でそのまとめを断る。モデルは結果を受け取ったあとの別の応答で書き直せる
  - PreToolUse の時点で、まとめの `message.id` が引けるとは限らない。hook が先に呼ばれて受け付けていても、流れの中では assistant のメッセージが `result` より必ず先に届く。受け付けたまとめが Agent と同じ応答のものなら、事後の突き合わせで失敗にする（`concludedAlongsideLaunch`）
  - 組を確かめられないものは、失敗の側に倒す（`concludedUnverified`）。受け付けたまとめが流れに見えていない、まとめの応答に `message.id` が無い、専門レビュワーを頼んだ応答に `message.id` が無い、のどれか。`StructuredOutput` の hook が tool_use の ID なしで来たときも、組を確かめられないので断る
- 専門レビュワーの中から専門レビュワーを頼む呼び出し（hook の入力に `agent_id` があるもの）は断り、数えない。数えるのはレビュー役（メインのスレッド）の呼び出しだけとする。入れ子の tool_use は `parent_tool_use_id` 付きで流れの組から外れ、数えると組が常に確かめられないものになり、正常なレビューまで失敗にするため
- 構造化の結果が無いときに、最後の文の中の JSON を拾って verdict にする救済の道はやめる。この道は `StructuredOutput` の守りを通らないため。構造化の結果が無ければ `not-structured` の失敗にする
- 結果のあとの数の突き合わせ（下の検出）も残し、守りを二重にする

### 「そろった」の数え方（種類ごと）

- hook で、起動を許した専門レビュワーの呼び出し（PreToolUse）を、tool_use の ID と種類（`subagent_type`。`yutaura-toolkit:` の頭は外す）で覚える
- PostToolUse の `tool_response.status` が `completed` なら完了、`async_launched` なら背景に回ったもの、ほかの値なら見たことのない status として数える（見たことのない値は `console.warn` に出す。`async_launched` と同じく、同じ種類の `completed` があっても救わない。結果を待つ形で動いたかを確かめられないため）。PostToolUseFailure が来たら失敗した呼び出しとして数える。どれも来ていないものは「結果が来ていない」とする
- 次の全部を満たすとき、そろったとする
  - 専門レビュワーを 1 つ以上起動している。webapp-review は専門レビュワーの結果をまとめる skill で、専門レビュワーを通さないまとめは webapp-review の結果として渡せないため
  - 結果が来ていない呼び出しが 0 件
  - 起動した種類のそれぞれに、`completed` の結果が 1 つ以上ある。失敗した呼び出しは、同じ種類のやり直しが成功すれば救われる。段の側にやり直しの仕組みは足さない。レビュー役が `StructuredOutput` を断られて、自分でやり直せるため
  - `async_launched` も見たことのない status も一度も見ていない。見たら、やり直しが成功しても救わない。根の対策（変数）が破れたことを意味し、同じことがまた起きうるため

### 結果がそろっていないレビューを通さない（検出）

レビュー役が結果を返したとき、そろっていない、または `result` の時点で背景の仕事の一覧（`background_tasks_changed`。`ambient` を除く。ADR-0027 の担当の安全網と同じ読み方）が空でなければ、結果が読めても `passed` にしない。決まったコード `specialists-unfinished` の失敗にする。失敗は既存の扱いどおり `outcome="failed"`・`escalate="true"` になり、チーフは自分で webapp-review をかけ直せる。

- 失敗の文には原因を言い切らず、数だけを書く（起動の回数と種類の数・completed・結果の無い種類・`async_launched`・見たことのない status・結果が来ていない・失敗・残った背景の仕事・まとめのあとの起動・頼んだのと同じメッセージのまとめ・組を確かめられないまとめ）。同じ数でも、原因は版や状況で変わりうるため
- `result` が `is_error` なら、背景の仕事より先にそれを見て `reviewer-error` にする
- 確かめる順は、`result` を読むときに背景の仕事、そのあと今までのレビュー役の失敗（`skill-not-used` など）、最後に数の突き合わせとする

### 期限を待たずに打ち切る条件

救えないと分かった run は、期限（30 分）まで待たずにその場で止め、`specialists-unfinished` の失敗にする。打ち切るのは次のどちらかのときだけとする。

- `async_launched` か見たことのない status を見たとき。やり直しても救わないと決めているので、待つ意味がない
- 同じ理由で、専門レビュワーの進み（起動・`completed`・失敗）が無いまま、まとめを 3 回続けて断ったとき。理由が変わるか、進みがあれば数え直す。断った合計では打ち切らない。結果を待つあいだの断りは正当な待ちで、専門レビュワーの多いレビューほど合計が増え、正常なレビューまで失敗にしてしまうため

### 記録

- レビュー役の 1 回の結果（成功でも失敗でも）に、専門レビュワーの記録（`specialists`）を載せ、レビューの回のログ（`review round`）に出す。中身は、起動した種類ごとの数、`completed` の数、status ごとの数（`asyncLaunched`・`unknown`・`noResult`・`failed`）、`result` の時点で残っていた背景の仕事の数、まとめを受け付けたあとに起動した数、専門レビュワーと同じ API 応答に書かれて受け付けたまとめの数、組を確かめられずに受け付けたまとめの数、まとめを断った合計の回数、専門レビュワーごとの `totalDurationMs` と `totalTokens`

### CLI で確かめたこと

同梱の CLI（SDK 0.3.347）を、台本どおりに答える偽の Messages API（`ANTHROPIC_BASE_URL` で向ける）につないで動かした（ADR-0027 と同じ方法）。

- 変数ありで Agent を呼ぶと、PostToolUse の `tool_response` は `{ status: "completed", agentType, content, totalDurationMs, totalTokens, totalToolUseCount, usage, … }` の形で来る
- 変数なしで呼ぶと、`{ status: "async_launched", isAsync: true, agentId, … }` で来る。`background_tasks_changed` も届く
- subagent が API エラーで終わると、PostToolUse は来ず、PostToolUseFailure が `error` の文とともに来る
- `tools: ["Read","Grep","Glob","Agent","Skill"]` と `outputFormat` を渡すと、メインの道具は `Agent`・`Glob`・`Grep`・`Read`・`Skill`・`StructuredOutput`（と遅延読み込みの置き場所）になる
- 1 回の応答に text・Agent・`StructuredOutput` を並べて返すと、CLI はブロックごとに別の `SDKAssistantMessage` で流す。`message.id` はどれも同じ（台本で付けた `msg_1`）。流れの順は「Agent のブロック → Agent の PreToolUse → `StructuredOutput` のブロック → その PreToolUse → その PostToolUse → Agent の PostToolUse（completed）」だった。この版では `StructuredOutput` の hook は Agent が走っている間に呼ばれたが、これは保証されていないので、事後の突き合わせに頼る
- `StructuredOutput` の呼び出しも PreToolUse を通る。deny すると、CLI はモデルに `StructuredOutput` を呼ぶよう重ねて促す。呼ばないまま終わると、`structured_output` の無い `result` になる

### 変えないこと

- レビューの段の振る舞い（直しを 2 回まで回すこと、`reviewOutcome` と `escalationReasons` の決め方）は変えない。新しい失敗は、既存の「レビュー役の 1 回の失敗」と同じ道を通る

## Alternatives Considered

- **まとめの文の中の印（「結果を待っている」「返っていない」）を探す**: 言い回しはモデルと skill の版で変わる。印が無いだけで黙って通るので、検出の主にはしない。#57 の途切れた文も、構造化の結果には現れない
- **専門レビュワーを foreground で呼ぶよう、hook で `run_in_background: false` を強いる（`updatedInput`）**: hook の決定で allow を返すと、設定の deny ルールより先に通してしまう（ADR-0026 の hook の方針）。変数なら schema から引数が消え、モデルがそもそも背景を選べない
- **背景の仕事の結果を待ってから結果を読む（最初の `result` で閉じずに続ける）**: ADR-0027 と同じく、待つ長さを CLI に預けることになり、期限と中断の扱いが増える。根の対策で背景の仕事は生まれないので、すり抜けたときは失敗にしてチーフに返すほうが壊れ方が少ない
- **呼び出しの ID ごとに、すべての呼び出しが completed であることを求める**: 一時的に失敗した呼び出しが 1 つあるだけで、レビュー役がやり直して結果を受け取っても、レビュー全体が失敗になる。種類ごとに数えれば、観点が欠けていないことは同じく守れる
- **レビュー役に SendMessage を許し、検証で専門レビュワーを続けて使わせる**: 新しく起動するより安いが、続けて使った agent が結果を待つ形で動くか、その結果が PostToolUse の `completed` として数えられるかを確かめていない。数え方の守りの外で専門レビュワーが動く道になるので、許さない。時間が期限の見直しの条件に当たったら、確かめたうえで改めて検討する
- **結果のあとの数の突き合わせだけにする**: Agent と `StructuredOutput` を同じメッセージで並べると、数はそろうのに、まとめは結果を見ずに書かれる。順序は、まとめを受け付ける時点でしか守れない
- **起動した数と返った数の食い違いを warn だけにする（担当の 2 つ目の信号と同じ扱い）**: 担当では、正常な run を誤って `failed` にしないことを優先した。レビューでは、誤って `passed` にするほうが害が大きい。失敗は相談になるだけで、チーフがかけ直せる

## Consequences

### Positive

- レビュー役が専門レビュワーの結果を待たずにまとめる経路が、道具の側で無くなる
- それでもすり抜けたときは `failed` になり、チーフが「問題なし」と取り違えてマージに進むことがない

### Negative

- 今まで専門レビュワーが背景に回って結果を待たずに終わっていた分、専門レビュワーが実際に最後まで走るので、レビュー 1 回の時間と使用量が増える。期限（レビュー役の 1 回 30 分・段全体 90 分）は変えない。round のログの `elapsedMs` が 1 回の期限の 7 割（21 分）を超える回や、`reason="timeout"`・`stage-timeout` が続けて出るなら、期限を延ばすか、webapp-review に起動する観点の数を絞らせるかを決め直す
- 専門レビュワーを並べて動かすには、1 つのメッセージに Agent を並べて呼ぶ必要がある（webapp-review の手順 3 はそう書いている）
- webapp-review の修正案の検証（手順 4）は、起動した専門レビュワーを SendMessage で続けて使うことを先に求める。レビュー役には SendMessage を許さないので、同じ種類の専門レビュワーを新しく起動する道（webapp-review に書かれた、続けて使えないときの道）になる。そのぶん専門レビュワーの起動が増え、1 回の時間と使用量がさらに増える。役割の文に、SendMessage は使えないので新しく頼むよう書き、断られる呼び出しの往復を省く。上の期限の見直しの条件は、この検証の分も含めて `specialists.runs` の数と `elapsedMs` で見る
- 構造化の結果を返す道具が使えないときの救済（最後の文の JSON）をやめたので、その場合は `not-structured` で失敗になる

### デプロイ後に確かめること

デプロイ後の最初の数件のレビューで、journald の `review round` のログを見る。

1. `outcome` が `passed`・`needs-fix` になる回があり、`specialists.completed` が 1 以上で、`statuses.asyncLaunched` が 0 であること（根の対策が効いている）
2. `reason="specialists-unfinished"` が出たら、`specialists` の数を見て、どの数が合っていないかを確かめる。`statuses.unknown` が 0 でなければ、warn の status の値を見て判定を合わせる
3. `elapsedMs` と `specialists.runs` の `durationMs`・`tokens` を見て、上の期限を見直す条件に当たっていないかを確かめる。`reason="timeout"` の回が無いこと

### Neutral

- `async_launched` と `completed` の値は、同梱の CLI の Agent の出力の型（`AgentOutput`）による。SDK を上げて値の名前が変わると、結果が返ったと数えられなくなり、すべてのレビューが失敗になる（黙って通る側には倒れない）。見たことのない値は warn に出るので、原因はすぐ分かる
- ADR-0027 の「レビュー役は変えない」は、この ADR で改める

## References

- [ADR-0026: 番頭が頼んだ手代の PR を banto がレビューする](0026-review-worker-pr-in-harness.md)
- [ADR-0027: 手代のセッションでは背景の仕事を使わせず、残ったまま終えた run を done にしない](0027-no-background-tasks-in-worker.md)
- `node_modules/@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts` の `AgentInput.run_in_background`・`AgentOutput`
