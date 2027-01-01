/**
 * The real Reviewsmith server, for the tests that hold the plugin against it. Its code is private to Reviewsmith's
 * repository, so it is loaded from a checkout of it that `REVIEWSMITH_CHECKOUT` names (an absolute path, with its
 * dependencies installed); without the variable those tests are skipped. The types here are what the tests use of
 * that code and no more, so that this repository is typechecked without a checkout.
 */
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

/** The checkout, or null when none is named. */
export const CHECKOUT: string | null = process.env.REVIEWSMITH_CHECKOUT || null;

const SERVER = "test/plugin-server.ts";

/** Throws when `checkout` is no checkout of Reviewsmith that has the plugin's test server. */
export function assertCheckout(checkout: string): void {
  if (!isAbsolute(checkout)) throw new Error("REVIEWSMITH_CHECKOUT must be an absolute path");
  for (const needed of [SERVER, "node_modules"])
    if (!existsSync(join(checkout, needed)))
      throw new Error(`REVIEWSMITH_CHECKOUT names no Reviewsmith checkout to test against: it has no ${needed}`);
}

export type PluginServer = {
  /** The server's origin, on loopback. */
  base: string;
  auth: {
    /** Read at each call: whose tools may propose to resolve (R-1027). */
    config: { resolveProposals: "all" | ReadonlySet<string> };
    connectedTools: {
      connections: { list(userId: number): { publicId: string; client: string }[] };
      ends: { endById(publicId: string): boolean };
    };
  };
  /** Who is signed in at the pages: alice. */
  alice: { headers: Record<string, string>; person: { id: number } };
  /** Alice types the code at `/connect`, presses Allow, and GitHub confirms them. */
  allows(code: string): Promise<void>;
  close(): Promise<void>;
};

/** What Reviewsmith's page sends with `PUT .../selection`. */
export type SelectionBody = {
  page: string;
  seq: number;
  headSha: string;
  mergeBase: string;
  headRef: string;
  baseRef: string;
  side: "LEFT" | "RIGHT";
  path: string;
  from: number;
  to: number;
  text: string;
};

async function load<T>(file: string): Promise<T> {
  if (CHECKOUT === null) throw new Error("REVIEWSMITH_CHECKOUT is not set");
  return (await import(pathToFileURL(join(CHECKOUT, file)).href)) as T;
}

/** The server's routes on a fake GitHub. `got` is told of each request for `/mcp` and `/oauth/token`. */
export async function startPluginServer(
  dir: string,
  options: { now?: () => number; got?: (what: string) => void } = {},
): Promise<PluginServer> {
  const { startPluginServer: start } = await load<{ startPluginServer: typeof startPluginServer }>(SERVER);
  return start(dir, options);
}

/** The path the server gives a selection. */
export async function selectionLabel(
  repo: { owner: string; repo: string; number: number },
  body: SelectionBody,
): Promise<string> {
  type Label = (of: typeof repo, lines: SelectionBody) => string;
  return (await load<{ selectionLabel: Label }>("src/shared/selection.ts")).selectionLabel(repo, body);
}
