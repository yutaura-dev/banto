import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { defaultGitTimeout, hardenedGitArgs, hardenedGitEnv } from "../git";

const run = promisify(execFile);

// src/git.ts の createGit を使わない理由: show でファイルの中身をバイト列のまま受け取るため。設定と環境変数は同じものを付ける
function git(args: string[]) {
  return run("git", hardenedGitArgs(args), { env: hardenedGitEnv(process.env), timeout: defaultGitTimeout(args) });
}

function gitBytes(args: string[]) {
  return run("git", hardenedGitArgs(args), { encoding: "buffer", env: hardenedGitEnv(process.env), timeout: defaultGitTimeout(args) });
}

const SUPERVISOR_PATH = "deploy/banto-deploy";
const UNITS_PATH = "deploy/systemd";

export type SupervisorInstallerOptions = {
  /** デプロイに使うリポジトリ（BANTO_DEPLOY_REPO） */
  repo: string;
  /** sha を取り出す bare repo。監督役の source.git と同じ場所を使う */
  sourceGitDir: string;
  /** 監督役を入れる場所（<state>/supervisor） */
  supervisorDir: string;
  /** systemd のユーザー unit を入れる場所 */
  unitsDir: string;
  /** systemctl --user daemon-reload */
  reloadUnits: () => Promise<void>;
};

type SupervisorFile = { path: string; target: string; mode: number };

/**
 * 監督役（deploy/banto-deploy と deploy/systemd/ の unit）を、デプロイする sha の中身に入れ替える（ADR-0017）。
 * 入れる先と権限は deploy/install.sh と同じにする。install.sh は最初に入れるときと bun を替えるときに主人が使う。
 *
 * いま動いているリリースの deploy/ でなく、入っているファイルそのものと比べる理由:
 * 監督役は主人が手で install.sh を実行して入れてきたので、current のリリースと入っている中身が一致する保証がないため。
 * 動くのは入っているファイルなので、それと比べれば、入れ替えが要るかを取りこぼさない。
 *
 * 作業中の checkout を使わず bare repo から取り出す理由: 主人が承認したのは sha の中身で、checkout はそれと違いうるため。
 */
export class SupervisorInstaller {
  constructor(private readonly options: SupervisorInstallerOptions) {}

  /** sha の中身と入っているものが違う監督役のファイルを、リポジトリの中のパスで返す */
  async changes(sha: string): Promise<string[]> {
    await this.fetch();
    const changed: string[] = [];
    for (const file of await this.files(sha)) {
      if (!(await this.sameAsInstalled(sha, file))) changed.push(file.path);
    }
    return changed;
  }

  /** 変わったファイルだけを入れ替え、入れ替えたファイルを返す。入れ替える前のものは <ファイル>.prev に残す */
  async install(sha: string): Promise<string[]> {
    await this.fetch();
    const files = await this.files(sha);
    const changed: { file: SupervisorFile; content: Buffer }[] = [];
    for (const file of files) {
      if (await this.sameAsInstalled(sha, file)) continue;
      changed.push({ file, content: await this.show(sha, file.path) });
    }
    if (changed.length === 0) return [];

    await mkdir(this.options.supervisorDir, { recursive: true });
    await mkdir(this.options.unitsDir, { recursive: true });
    // 先に全部を .next に書いてから入れ替える理由: 書き込みで落ちたとき、一部だけ新しい監督役が残るのを減らすため
    for (const { file, content } of changed) {
      await writeFile(`${file.target}.next`, content);
      await chmod(`${file.target}.next`, file.mode);
    }
    for (const { file } of changed) {
      await copyFile(file.target, `${file.target}.prev`).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
      // 上書きでなく rename にする理由: 動いている監督役の bash は script を少しずつ読むので、
      // 同じファイルを書き換えると途中から新しい中身を読んでしまう。rename なら動いているものは古い中身を読み続ける
      await rename(`${file.target}.next`, file.target);
    }
    await this.options.reloadUnits();
    return changed.map(({ file }) => file.path);
  }

  private async fetch(): Promise<void> {
    const { repo, sourceGitDir } = this.options;
    try {
      await git(["-C", sourceGitDir, "rev-parse", "--git-dir"]);
    } catch {
      await git(["clone", "--bare", "--quiet", repo, sourceGitDir]);
    }
    await git(["-C", sourceGitDir, "fetch", "--quiet", repo, "+refs/heads/main:refs/heads/main"]);
  }

  private async files(sha: string): Promise<SupervisorFile[]> {
    const { stdout } = await git(["-C", this.options.sourceGitDir, "ls-tree", "--name-only", `${sha}:${UNITS_PATH}`]);
    const units = stdout
      .split("\n")
      .filter((name) => name !== "")
      .sort()
      .map((name) => ({ path: `${UNITS_PATH}/${name}`, target: join(this.options.unitsDir, name), mode: 0o644 }));
    return [{ path: SUPERVISOR_PATH, target: join(this.options.supervisorDir, basename(SUPERVISOR_PATH)), mode: 0o755 }, ...units];
  }

  private async show(sha: string, path: string): Promise<Buffer> {
    const { stdout } = await gitBytes(["-C", this.options.sourceGitDir, "show", `${sha}:${path}`]);
    return stdout;
  }

  private async sameAsInstalled(sha: string, file: SupervisorFile): Promise<boolean> {
    const installed = await readFile(file.target).catch(() => undefined);
    return installed !== undefined && installed.equals(await this.show(sha, file.path));
  }
}
