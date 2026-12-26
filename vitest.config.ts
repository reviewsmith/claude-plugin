import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    // node:sqlite, which a Reviewsmith checkout's server uses, prints an ExperimentalWarning on import; silence only that.
    execArgv: ["--disable-warning=ExperimentalWarning"],
    // The limits catch a test that hangs; they are not speed checks. With every core busy (a full run
    // beside other work, load 30 on 12 cores) tests that take 1 s alone ran past the default 5 s.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
