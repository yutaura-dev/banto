import { plainText } from "./persona";

export type ChiefToolsRestartDeps = {
  /** 許した変更を効かせる処理がすべて終わるまで待つ */
  idle: () => Promise<void>;
  /** banto-deploy@*.service が動いているか。確かめられなければ投げる */
  deployRunning: () => Promise<boolean>;
  /** banto を立ち上げ直すよう頼む（終わりは待たない） */
  restart: () => Promise<void>;
  /** #main に知らせる。届かなくても投げない */
  notify: (text: string) => Promise<void>;
};

const DEPLOYING =
  "チーフの道具の変更は許されて記録しましたが、デプロイが動いているので、banto を立ち上げ直していません。banto を立ち上げ直せば効きます。デプロイが終わったら、立ち上げ直しを頼んでください。";

/**
 * 主人が許したチーフの道具の変更を効かせるため、banto を立ち上げ直す。チーフの道具はセッションを始めるときにしか渡せないため。
 * - 許した変更をすべて記録し終えてから頼む: 途中で止めて、ほかの許しの記録を切らないため
 * - デプロイ中は立ち上げ直さない: 監督役の入れ替えやデプロイの途中で banto を止めないため。確かめられないときも、デプロイ中とみなす
 */
export async function restartForChiefTools(deps: ChiefToolsRestartDeps): Promise<"restarted" | "deploying" | "failed"> {
  await deps.idle();
  let deploying: boolean;
  try {
    deploying = await deps.deployRunning();
  } catch {
    deploying = true;
  }
  if (deploying) {
    await deps.notify(DEPLOYING);
    return "deploying";
  }
  try {
    await deps.restart();
  } catch (error) {
    await deps.notify(
      `チーフの道具の変更は許されて記録しましたが、banto を立ち上げ直せませんでした（${plainText(error instanceof Error ? error.message : String(error))}）。banto を立ち上げ直せば効きます。`,
    );
    return "failed";
  }
  return "restarted";
}
