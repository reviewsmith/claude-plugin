/**
 * One session of the Claude Code plugin as a process of its own, for the tests of its lock. The folder is
 * `REVIEWSMITH_CLAUDE_HOME`; what it did is one JSON line on stdout.
 *
 *     node test/plugin-process.ts count <n>    adds 1 to `expiresAt`, n times, each in a change of its own
 *     node test/plugin-process.ts hold         takes the lock, says {"held":true} and never lets go
 *     node test/plugin-process.ts post <path>  one `Connection.post`, answered with its status or its error
 */
import { Connection } from "../plugin/src/connection.ts";
import { Home, homeDir } from "../plugin/src/home.ts";

const [what, arg = ""] = process.argv.slice(2);
if (!process.env.REVIEWSMITH_CLAUDE_HOME) throw new Error("REVIEWSMITH_CLAUDE_HOME is not set");
const home = new Home(homeDir(process.env));
const say = (answer: unknown) => console.log(JSON.stringify(answer));

if (what === "count") {
  for (let i = 0; i < Number(arg); i++)
    await home.change((now) => (now === null ? null : { ...now, expiresAt: now.expiresAt + 1 }));
  say({ counted: Number(arg) });
} else if (what === "hold") {
  await home.change(async (now) => {
    say({ held: true });
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    return now;
  });
} else if (what === "post") {
  try {
    say({ status: (await new Connection(home).post(arg, {})).status });
  } catch (e) {
    say({ error: e instanceof Error ? e.name : "unknown" });
  }
}
