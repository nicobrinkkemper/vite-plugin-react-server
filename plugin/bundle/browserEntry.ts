import { isAbsolute, relative, resolve } from "node:path";
import { normalizePath } from "vite";
import type { ResolvedUserOptions } from "../types.js";

type EntryOptions = Pick<ResolvedUserOptions, "clientEntry" | "projectRoot">;

/**
 * The manifest key of the `clientEntry` option: its path relative to the
 * project root, the way Vite keys an input. Undefined when the option is unset.
 */
export function clientEntryKey({
  clientEntry,
  projectRoot,
}: EntryOptions): string | undefined {
  if (typeof clientEntry !== "string" || clientEntry === "") return undefined;
  const root = normalizePath(projectRoot);
  const entry = normalizePath(clientEntry);
  // "/src/client.tsx" is root-relative, as in a script src.
  const path =
    isAbsolute(entry) && !entry.startsWith(`${root}/`) ? `.${entry}` : entry;
  return normalizePath(relative(root, resolve(root, path)));
}

/**
 * The built files a document loads to hydrate, read off the static build's
 * manifest: the chunk of `index.html`, and the `clientEntry` option's.
 *
 * An entry that is an input of its own gets its own chunk, and the html that
 * only loads that entry then has no manifest record. An html with more scripts
 * keeps one, so both are returned; a browser evaluates a module once however
 * many scripts name it.
 */
export function browserEntryFiles(
  staticManifest: Record<string, { file?: string } | undefined> | undefined,
  options: EntryOptions
): string[] {
  const files = new Set<string>();
  for (const key of ["index.html", clientEntryKey(options)]) {
    const file = key === undefined ? undefined : staticManifest?.[key]?.file;
    if (file) files.add(file);
  }
  return [...files];
}
