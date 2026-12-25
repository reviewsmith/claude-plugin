/**
 * One session's editor of the Claude Code plugin as a process of its own, open and showing nothing:
 *
 *     node test/plugin-editor.ts <folder> <claudeDir> <home>
 *
 * It says {"owner":…} on stdout once started, and ends on SIGTERM as `main.mjs` does.
 */
import { Editor } from "../plugin/src/editor.ts";

const [folder, claudeDir, home] = process.argv.slice(2);
if (!folder || !claudeDir || !home) throw new Error("node test/plugin-editor.ts <folder> <claudeDir> <home>");
const editor = new Editor({ folder, claudeDir, home, onDiff: () => undefined });
process.on("SIGTERM", async () => {
  await editor.stop();
  // No `process.exit`: whatever `stop` left running would keep the process alive.
  process.removeAllListeners("SIGTERM");
});
await editor.setOpen(true);
await editor.start();
console.log(JSON.stringify({ owner: editor.owner }));
