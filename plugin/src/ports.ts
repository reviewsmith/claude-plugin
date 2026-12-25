// The port and token the programs of one folder share (R-306), in a private file of the plugin's folder.
import { createHash, randomBytes } from "node:crypto";
import { link, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { codeOf, makePrivateDir, privateDir, readPrivate } from "./home.ts";

/** `n` counts the folder's ports: a new one is `n + 1`. A broken file reads as port 0. */
export type Kept = { n: number; port: number; token: string };

export const sameKept = (a: Kept | null, b: Kept | null) =>
  a?.n === b?.n && a?.port === b?.port && a?.token === b?.token;

/**
 * The folder's file is `editor-<hash of its real path>-<n>.json`, and the highest `n` counts. A file is never
 * changed: another port is a file with the next number, which only one program can make. So of several that give
 * a port up, one decides on the next, and none can undo what another has just decided.
 */
export class Ports {
  private readonly home: string;
  private readonly name: string;

  /** `folder` is a real path. */
  constructor(home: string, folder: string) {
    this.home = home;
    this.name = `editor-${createHash("sha256").update(folder).digest("hex").slice(0, 32)}`;
  }

  /** Refuses with a `HomeError` what others could have read. */
  async read(): Promise<Kept | null> {
    for (;;) {
      if (!(await privateDir(this.home))) return null;
      const n = Math.max(...(await this.numbers()));
      if (n < 0) return null;
      const text = await readPrivate(this.path(n));
      // Gone since it was listed: there is a newer one.
      if (text !== null) return keptOf(n, text);
    }
  }

  /** Makes `kept` the folder's port; false when another program was first. */
  async publish(kept: Kept): Promise<boolean> {
    await makePrivateDir(this.home);
    const path = this.path(kept.n);
    // Written whole and then given its name, which fails when the name is taken.
    const temp = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ port: kept.port, token: kept.token }), { mode: 0o600, flag: "wx" });
      await link(temp, path);
    } catch (e) {
      if (codeOf(e) === "EEXIST") return false;
      throw e;
    } finally {
      await rm(temp, { force: true });
    }
    // A program that slept may have made a number that is long past.
    if (!sameKept(await this.read(), kept)) {
      await rm(path, { force: true });
      return false;
    }
    for (const n of await this.numbers()) if (n >= 0 && n < kept.n) await rm(this.path(n), { force: true });
    return true;
  }

  private path(n: number): string {
    return join(this.home, `${this.name}-${n}.json`);
  }

  /** The numbers there are, after a -1. */
  private async numbers(): Promise<number[]> {
    const numbers = [-1];
    for (const name of await readdir(this.home)) {
      const n = name.startsWith(`${this.name}-`) ? /^(\d{1,15})\.json$/.exec(name.slice(this.name.length + 1)) : null;
      if (n) numbers.push(Number(n[1]));
    }
    return numbers;
  }
}

function keptOf(n: number, text: string): Kept {
  let read: unknown;
  try {
    read = JSON.parse(text);
  } catch {
    read = null;
  }
  const { port, token } = (read ?? {}) as Record<string, unknown>;
  const good = Number.isInteger(port) && (port as number) > 0 && (port as number) < 65_536;
  if (!good || typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return { n, port: 0, token: "" };
  return { n, port: port as number, token };
}
