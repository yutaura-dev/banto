# ADR-0027: 手代のセッションでは背景の仕事を使わせず、残ったまま終えた run を done にしない

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

手代が Agent の道具を `run_in_background`（既定）で動かし、「結果を待ちます」と書いてターンを終えたことがあった。banto はターンの終わり（最初の `result`）を run の終わりとみなして `done` の worker-report を出した。背景の agent の結果を受け取る人がいなくなり、作業は commit したまま push されずに止まった。主人が「続けて」と返信して再開しても、手代は待っているつもりのまま空の報告で終わった。別の 2 つの run でも同じことが起きている。

守りたいことは 2 つある。

- **不変条件 1**: 手代の run は、手代が起こした背景の仕事（subagent、背景の Bash、Monitor など）が残っているあいだは、`done` として報告されない
- **不変条件 2**: 手代に「待っている結果は届かない」状態を作らない

### SDK の挙動を確かめた

推測で決めないよう、SDK（`@anthropic-ai/claude-agent-sdk` 0.3.347、同梱の CLI 2.1.347）を、台本どおりに答える偽の Messages API（`ANTHROPIC_BASE_URL` で向ける）につないで動かした。分かったこと:

1. 文字列の prompt で動かした query でも、CLI は最初の `result` のあと流れを閉じない。背景の仕事が終わると `task_notification` を出し、その知らせを入れた次のターンを回して、2 つ目の `result` を出す。banto は最初の `result` で読むのをやめて query を閉じるので、その時点で背景の仕事ごと切れる。これが不具合の仕組み
2. 背景の仕事が増減するたびに `background_tasks_changed`（そのとき生きている背景の仕事の一覧。置き換えの意味）が届く。最初の `result` の時点で、一覧が空でないかどうかで「残したまま終えた」と分かる
3. 環境変数 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` を渡すと:
   - Agent と Bash の入力の schema から `run_in_background` が消える
   - それでも Agent に `run_in_background: true` が渡されると、同期で動き、subagent の結果が tool_result で返る
   - Bash に渡すと入力の検査で断られ、モデルは付けずにやり直せる
   - Bash が timeout を過ぎても背景に移らず、止められる（exit 143）
   - subagent の中でも同じ（subagent に渡る道具の schema にも `run_in_background` が無い）
4. ただし、この変数だけでは Monitor・CronCreate・ScheduleWakeup・Workflow が残る。Monitor は変数があっても背景の仕事を作り、ターンのあとに結果を届けた
5. `disallowedTools` でこれらを外すと、道具の一覧から消え、呼ばれても「このセッションでは subagent の中でも使えない」と断られる
6. 背景の Bash（`sleep 6; touch <印>`）を残したまま最初の `result` で query を閉じると、印のファイルは作られず、プロセスも残らなかった。SDK は閉じるときに CLI が終わるのを待ち（約 2 秒）、CLI は背景の仕事も止める。安全網で止めたあとに続けても、前の背景の仕事と worktree を取り合わない

CLI 自身も、ターンのあとに背景の仕事を待つ。ただし待つ長さは「数分から数時間、条件しだい」で、版によって変わりうる。

## Decision

候補の (a)（背景の実行を使えなくする）を主とし、(b) の一部（SDK の知らせを見る）を、done にしないための安全網にだけ使う。

### 背景の仕事を作れなくする（主）

- 手代のセッションの env に、必ず `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` を入れる。banto の環境から引き継いだ値より優先する
- `disallowedTools` で、変数では止まらない道具を外す: `Monitor`、`CronCreate`、`CronDelete`、`CronList`、`ScheduleWakeup`、`Workflow`
- 手代の役割の文に、背景の実行は使えないこと、結果を待つ必要がある仕事はターンの中で終わらせることを書く
- Agent は同期で動くので、subagent の結果は同じターンの中で手代に届く。不変条件 2 は、背景の仕事そのものが生まれないことで守る

### 残ったまま終えたら done にしない（安全網）

- 手代の run を読む間、`background_tasks_changed` の一覧を覚えておく（`ambient` の印のものは数えない。SDK の説明で、活動ではない見張りに付く印のため）
- `result` が届いたとき、一覧が空でなければ、その run を `done` にしない。query を止め、`failed` として「背景の仕事を残したままターンを終えたので止めた」と返す。番頭への worker-report は `status="failed"` になる
- 失敗の文には、手代に何を伝えて続ければよいかを書く（背景の実行は使えないので、結果が要る仕事は同期でやり直す）。番頭は `continue`（ADR-0028）でそのスレッドを続けさせられる
- 失敗には決まったコード（`background-tasks-left`）を付ける。PR のレビューの段（ADR-0026）で手代に指摘を直させている途中に安全網が働いたときも、段の終わり（直しの前の報告を `done` で渡す）にせず、`status="failed"` で番頭に渡す。直しが push されていないのに完了に見えないようにするため
- 安全網が働いたら、スレッド・段（手代の作業 `work` か、レビューの段の直し `review-fix` か）・セッション ID と残っていた背景の仕事の数・種類を journald に出す（`worker run` の `background-tasks-left`）。SDK を上げたあとに働いた回数を数えられるようにする
- レビューの段で働いたときは、段の理由を `background-tasks-left` にして段のログに出し、レビューの結果（PR、何回目か）を付けて `failed` で渡す。番頭への `<worker-report>` には、決まったコードだけを `reason` の属性として載せる（`reason="background-tasks-left"`）

### 安全網が黙って効かなくならないようにする

- メッセージの名前（`init`、`background_tasks_changed`、`task_started`、`task_updated`、`task_notification`）は、SDK の型から取った定数で比べる。SDK を上げて名前が変わると typecheck で落ちる
- `system/init` の道具の一覧を、同梱の CLI が背景の実行を止めた手代に出す道具の一覧（`KNOWN_WORKER_TOOLS`）と比べ、知らない道具があればスレッドとともに warn を 1 回出す（`unknown-tools`）。CLI が背景の仕事を作る新しい道具を足したとき、`disallowedTools` に足すべきかを確かめるきっかけにする。知らないだけで止めると、SDK を上げるたびに手代が動かなくなるので止めない
- 2 つ目の信号として、背景で始まった仕事（`task_started` の `is_backgrounded: true`、または `task_updated` で背景に移ったもの）と、その終わり（`task_notification`）の対を見る。`result` の時点で一覧は空なのに終わっていない仕事が残っていれば、warn を出す（`background-signal-mismatch`）。一覧の知らせが届かなくなったことに気づくため
- `failed` にする判定は、今までどおり一覧（`background_tasks_changed`）だけにする。2 つ目の信号は CLI の版で出し方が変わりうるので、正常な run を誤って `failed` にしないため
- 安全網が働くのは、上の (a) をすり抜けたとき（SDK が新しい背景の道具を足した、ユーザーの設定が変数を打ち消した、など）だけで、普段は働かない

### レビュー役は変えない（ADR-0038 で改めた）

> この節の見立ては誤っていた。結果が読めて中身が欠けている場合（専門レビュワーの結果を待たずにまとめた場合）を見落としていた。レビュー役にも同じ変数を入れ、結果がそろわないレビューを失敗にすることにした（[ADR-0038](0038-reviewer-waits-for-specialists.md)）。


- PR をレビューするレビュー役（ADR-0026）も Agent を使えるが、この ADR では変えない。レビュー役は構造化の出力（`structured_output`）で結果を返し、結果が読めなければレビューの失敗として扱う。`done` と取り違えることはなく、不変条件 1 の対象ではない

## Alternatives Considered

- **(b) SDK の背景の仕事の知らせを受け取り、残っているあいだは run を続ける**: 1 の挙動のとおり、最初の `result` で抜けずに読み続ければ、CLI が次のターンを回す。ただし、
  - どれだけ待つかを banto が決めないと、run の長さが CLI の待ち方（数分から数時間）に引きずられ、並列数の枠をその間ふさぐ
  - banto が期限を置くと、期限で止めたときに「待っている結果は届かない」状態がまた生まれる。期限・中断・再起動のそれぞれで、背景の仕事をどう止め、手代に何を伝えるかを決める必要があり、壊れ方が増える
  - banto が再起動すると背景の仕事は消える（再開した CLI は `unfinished_at_resume` で閉じる）。再開した手代に、消えた仕事を待たせない工夫が別に要る
  - 背景で並べたい場面（調べものを並列にする）は、同期の Agent を 1 つのメッセージに並べて呼べば、同じく並列に動く
- **(a) を `canUseTool` や hook で `run_in_background: true` を断って実現する**: auto モードでは、分類器が通した呼び出しは `canUseTool` を通らない。hook なら必ず通るが、断るとモデルは付け直してやり直すまで 1 往復を無駄にし、Monitor・Workflow などは別に断る必要がある。変数は schema から引数を消すので、モデルがそもそも使おうとしない
- **安全網を置かず (a) だけにする**: CLI の版が上がって背景の道具が増えたとき、黙って不具合が戻る。安全網は `result` の時点で一覧を見るだけで、状態を増やさない
- **安全網で、残った背景の仕事の結果を待ってから done にする**: (b) と同じ期限・中断の扱いが要る。安全網が働くのは (a) をすり抜けたまれな場合なので、失敗として番頭に返し、番頭が `continue` で続けさせるほうが壊れ方が少ない

## Consequences

### Positive

- 手代が背景の仕事を残して「待ちます」と終える経路が、道具の側で無くなる
- それでもすり抜けたときは `failed` になり、番頭が `done` と取り違えて PR の無い仕事を完了と伝えることがない

### Negative

- 手代は長い Bash（dev サーバなど）を背景で動かしておけない。必要なら timeout の中で終わる形にするか、主人に相談する
- subagent を並べたいときは、1 つのメッセージに並べて呼ぶ必要がある。並べ忘れると直列になり、run が長くなる
- 安全網が働いたときは、その run の作業は途中で止まる。番頭が `continue` で続けさせる手間が要る

### Neutral

- 変数と外す道具の一覧は CLI の版に依存する。SDK を上げるときに、背景の仕事を作る道具が増えていないかを確かめる（安全網が `failed` で知らせる）
- 安全網は `background_tasks_changed` の知らせに頼る。名前が変われば typecheck で、知らせが届かなくなれば 2 つ目の信号の warn で気づける。形（`tasks` の中身）だけが変わったときは気づけないことがある。主の対策（変数と道具を外すこと）は別に効く
- 作業するリポジトリの `.claude/settings.json` の `env` が変数を打ち消せるかは確かめていない。打ち消されても安全網で `failed` になる

## References

- [ADR-0010: 番頭も手代も auto で動かす](0010-auto-permission-mode.md)
- [ADR-0018: 再起動で切れた手代を再開する](0018-resume-interrupted-workers-after-restart.md)
- [ADR-0026: 番頭が頼んだ手代の PR を banto がレビューする](0026-review-worker-pr-in-harness.md)
- [ADR-0028: 番頭が、自分の頼んだ手代のスレッドを続けさせる](0028-main-continues-delegated-worker.md)
- `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` の `SDKBackgroundTasksChangedMessage`、`SDKTaskNotificationMessage`、`Query.backgroundTasks`
