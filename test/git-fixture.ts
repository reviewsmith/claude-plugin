/**
 * A real git checkout for the tests: an empty repository with an `origin` that is not on GitHub. Its remotes are
 * only named, never fetched.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

export type Checkout = {
  /** The checkout's folder. */
  work: string;
  /** Points the remote `name` at `url` (added when missing). */
  setRemoteUrl(name: string, url: string): Promise<void>;
  cleanup(): Promise<void>;
};

const run = promisify(execFile);

export async function makeCheckout(): Promise<Checkout> {
  const work = await mkdtemp(join(tmpdir(), "rd-plugin-checkout-"));
  // Neither the person's git config nor a repository the environment points at.
  const env = { PATH: process.env.PATH, HOME: work, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args: string[]) => run("git", ["-C", work, ...args], { env });
  const setRemoteUrl = async (name: string, url: string) => {
    await git("config", `remote.${name}.url`, url);
  };
  await git("init", "-q", "-b", "main");
  await setRemoteUrl("origin", pathToFileURL(join(work, "..", "remote.git")).href);
  return { work, setRemoteUrl, cleanup: () => rm(work, { recursive: true, force: true }) };
}
