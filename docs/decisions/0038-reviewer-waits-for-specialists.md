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
- 変数では止まらない道具（`Monitor`・`CronCreate`・`CronDelete`・`CronList`・`ScheduleWakeup`・`Workflow`）を、担当と同じく `disallowedTools` で外す。道具の許可リストの hook でも断るので、二重の守りになる
- レビュー役の役割の文に、専門レビュワーの結果をすべて受け取ってからまとめること、そろわない結果はレビューの失敗として扱われることを書く

### 結果がそろっていないレビューを通さない（検出）

レビュー役が結果を返したとき、次のどれかに当たれば、結果が読めても `passed` にしない。決まったコード `specialists-unfinished` の失敗にし、失敗の文に「専門レビュワーの結果を待たずに終わった」と書く。失敗は既存の扱いどおり `outcome="failed"`・`escalate="true"` になり、チーフは自分で webapp-review をかけ直せる。

1. **起動した専門レビュワーの数と、結果が返った数が合わない**: hook で、起動を許した専門レビュワー（PreToolUse）を tool_use の ID で覚える。PostToolUse の `tool_response.status` が `completed` のものだけを、結果が返ったと数える。背景で起動されたもの（`async_launched`）、失敗したもの（PostToolUse が来ない）、ID が無く突き合わせられないものは、返っていないものとして扱う
2. **専門レビュワーを 1 つも起動していない**: webapp-review は専門レビュワーの結果をまとめる skill である。専門レビュワーを通さないまとめを、webapp-review の結果として渡さない
3. **背景の仕事が残っている**: `background_tasks_changed` の一覧（`ambient` を除く）が、`result` の時点で空でない。ADR-0027 の担当の安全網と同じ読み方をする

確かめる順は、今までのレビュー役の失敗（`skill-not-used` など）のあとに 1 と 2、`result` を読む前に 3 とする。

### 変えないこと

- レビューの段の振る舞い（直しを 2 回まで回すこと、`reviewOutcome` と `escalationReasons` の決め方）は変えない。新しい失敗は、既存の「レビュー役の 1 回の失敗」と同じ道を通る

## Alternatives Considered

- **まとめの文の中の印（「結果を待っている」「返っていない」）を探す**: 言い回しはモデルと skill の版で変わる。印が無いだけで黙って通るので、検出の主にはしない。#57 の途切れた文も、構造化の結果には現れない
- **専門レビュワーを foreground で呼ぶよう、hook で `run_in_background: false` を強いる（`updatedInput`）**: hook の決定で allow を返すと、設定の deny ルールより先に通してしまう（ADR-0026 の hook の方針）。変数なら schema から引数が消え、モデルがそもそも背景を選べない
- **背景の仕事の結果を待ってから結果を読む（最初の `result` で閉じずに続ける）**: ADR-0027 と同じく、待つ長さを CLI に預けることになり、期限と中断の扱いが増える。根の対策で背景の仕事は生まれないので、すり抜けたときは失敗にしてチーフに返すほうが壊れ方が少ない
- **起動した数と返った数の食い違いを warn だけにする（担当の 2 つ目の信号と同じ扱い）**: 担当では、正常な run を誤って `failed` にしないことを優先した。レビューでは、誤って `passed` にするほうが害が大きい。失敗は相談になるだけで、チーフがかけ直せる

## Consequences

### Positive

- レビュー役が専門レビュワーの結果を待たずにまとめる経路が、道具の側で無くなる
- それでもすり抜けたときは `failed` になり、チーフが「問題なし」と取り違えてマージに進むことがない

### Negative

- 判定を厳しくしたので、専門レビュワーの呼び出しが入力の誤りなどで一度失敗し、やり直して成功した場合も、`specialists-unfinished` で失敗になる。そのときはチーフが webapp-review をかけ直す手間が要る。journald の段の終わりの `reason` で回数を数え、多ければ、失敗した呼び出しを数から外すかを決め直す
- 専門レビュワーを並べて動かすには、1 つのメッセージに Agent を並べて呼ぶ必要がある（webapp-review の手順 3 はそう書いている）

### Neutral

- `async_launched` と `completed` の値は、同梱の CLI の Agent の出力の型（`AgentOutput`）による。SDK を上げて値の名前が変わると、結果が返ったと数えられなくなり、すべてのレビューが失敗になる（黙って通る側には倒れない）
- ADR-0027 の「レビュー役は変えない」は、この ADR で改める

## References

- [ADR-0026: 番頭が頼んだ手代の PR を banto がレビューする](0026-review-worker-pr-in-harness.md)
- [ADR-0027: 手代のセッションでは背景の仕事を使わせず、残ったまま終えた run を done にしない](0027-no-background-tasks-in-worker.md)
- `node_modules/@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts` の `AgentInput.run_in_background`・`AgentOutput`
