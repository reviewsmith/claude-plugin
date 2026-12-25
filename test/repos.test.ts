import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitFailed, repoOf, reposOf } from "../plugin/src/repos.ts";
import { makeCheckout } from "./git-fixture.ts";

describe("a remote's address", () => {
  it.each([
    "git@github.com:Acme/Shop.git",
    "git@github.com:acme/shop",
    "github.com:Acme/Shop.git",
    "git@GitHub.com:/acme/shop.git",
    "ssh://git@github.com/Acme/Shop.git",
    "ssh://git@GitHub.com:22/acme/shop",
    "https://github.com/ACME/shop.git",
    "https://github.com/acme/shop/",
    "https://someone:secret@github.com/acme/Shop",
    "git://github.com/acme/shop.git",
    "ssh://git@ssh.github.com:443/Acme/Shop.git",
    "ssh://git@ssh.github.com/acme/shop.git",
    "git@ssh.github.com:acme/shop.git",
    "https://www.github.com/acme/shop",
  ])("%s is acme/shop", (address) => {
    expect(repoOf(address)).toBe("acme/shop");
  });

  it.each([
    "git@gitlab.com:acme/shop.git",
    "git@github.com.evil.example:acme/shop.git",
    "https://github.com@evil.example/acme/shop",
    "https://evil.example/github.com/acme/shop",
    "https://notgithub.com/acme/shop",
    "https://api.github.com/acme/shop",
    "https://www.github.com.evil.example/acme/shop",
    "ssh://git@ssh-github.com:443/acme/shop.git",
    "ssh://git@ssh.github.com.evil.example:443/acme/shop.git",
    "/home/someone/github.com:acme/shop",
    "../shop",
    "file:///github.com/acme/shop",
    "https://github.com/acme",
    "https://github.com/acme/shop/tree",
    "git@github.com:acme/..",
    "git@github.com:acme/sh op",
    "ext::sh -c x github.com:acme/shop",
    "",
  ])("%j is none", (address) => {
    expect(repoOf(address)).toBeNull();
  });
});

describe("a folder", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rd-repos-"));
    // The temporary folder may lie in a checkout.
    vi.stubEnv("GIT_CEILING_DIRECTORIES", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("names every GitHub remote once, also from a folder within, whatever the environment points at", async () => {
    const fx = await makeCheckout();
    try {
      await fx.setRemoteUrl("github", "git@github.com:Acme/Shop.git");
      await fx.setRemoteUrl("again", "https://github.com/acme/shop");
      await fx.setRemoteUrl("fork", "ssh://git@github.com/Someone/Shop");
      await fx.setRemoteUrl("other", "https://gitlab.com/acme/tools.git");
      const within = join(fx.work, "within");
      mkdirSync(within);
      vi.stubEnv("GIT_DIR", join(dir, "nowhere"));
      expect((await reposOf(within)).sort()).toEqual(["acme/shop", "someone/shop"]);
    } finally {
      await fx.cleanup();
    }
  });

  it("that is no checkout has none", async () => {
    expect(await reposOf(dir)).toEqual([]);
    // A git that speaks the person's language, which not every machine's does.
    const script = `#!/bin/sh
[ "$LC_ALL" = C ] && why="not a git repository (or any of the parent directories): .git" || why="to nie jest repozytorium"
echo "fatal: $why" >&2
exit 128
`;
    writeFileSync(join(dir, "git"), script, { mode: 0o755 });
    vi.stubEnv("PATH", dir);
    vi.stubEnv("LC_ALL", "pl_PL.UTF-8");
    expect(await reposOf(dir)).toEqual([]);
  });

  it("fails when git refuses, is missing, or takes too long, without a word of git's", async () => {
    const failure = async () => {
      const error = await reposOf(dir).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(GitFailed);
      expect(String(error)).not.toContain(dir);
    };
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const git = (script: string) => writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    vi.stubEnv("PATH", bin);
    await failure();
    git(`echo "fatal: detected dubious ownership in repository at '${dir}'" >&2; exit 128`);
    await failure();
    git("while :; do :; done");
    await failure();
  });
});
