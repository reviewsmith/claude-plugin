// The GitHub repositories a folder is a checkout of (R-305): their selections alone may reach its sessions.
import { execFile } from "node:child_process";

const GIT_MS = 5000;
/** The server takes no more in one request. */
const MAX_REPOS = 50;
/** `ssh.github.com` is GitHub's ssh on port 443, for networks that close 22. */
const HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);
const SCHEMES = new Set(["https:", "http:", "ssh:", "git:", "git+ssh:"]);
const NAME = /^[a-z0-9_.-]+$/;

/** Git gave no answer: missing, out of time, or refusing the folder. Its own words hold a path and are dropped. */
export class GitFailed extends Error {
  override name = "GitFailed";
  constructor() {
    super("Git could not list the folder's remotes.");
  }
}

/** `owner/name` in lower case when `remote` is an address on github.com, else null. */
export function repoOf(remote: string): string | null {
  let host: string;
  let path: string;
  // `git@github.com:owner/name.git`, which is no URL.
  const short = /^(?:[^@/:\s]+@)?([^@/:\s]+):(?!\/\/)(.*)$/.exec(remote);
  if (short !== null) {
    [, host = "", path = ""] = short;
  } else {
    let url: URL;
    try {
      url = new URL(remote);
    } catch {
      return null;
    }
    if (!SCHEMES.has(url.protocol)) return null;
    host = url.hostname;
    path = url.pathname;
  }
  if (!HOSTS.has(host.toLowerCase())) return null;
  const parts = path
    .toLowerCase()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/, "")
    .split("/");
  const good = parts.length === 2 && parts.every((part) => NAME.test(part) && part !== "." && part !== "..");
  return good ? parts.join("/") : null;
}

/** Every repository on github.com among the remotes of `folder`; none outside a checkout. Throws `GitFailed`. */
export async function reposOf(folder: string): Promise<string[]> {
  // A session started from a git hook would have another repository's folder in these.
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, ...env } = process.env;
  const text = await new Promise<string>((resolve, reject) => {
    const options = { cwd: folder, timeout: GIT_MS, env: { ...env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" } };
    execFile("git", ["remote", "-v"], options, (error, stdout, stderr) => {
      if (error === null) resolve(stdout);
      else if (/^fatal: not a git repository \(or any /m.test(stderr)) resolve("");
      else reject(new GitFailed());
    });
  });
  const repos = new Set<string>();
  for (const line of text.split("\n")) {
    // `<name>\t<address> (fetch)`, and more behind it in a partial clone.
    const address = /^[^\t]*\t(.*?) \((?:fetch|push)\)/.exec(line)?.[1];
    const repo = address === undefined ? null : repoOf(address);
    if (repo !== null) repos.add(repo);
  }
  return [...repos].slice(0, MAX_REPOS);
}
