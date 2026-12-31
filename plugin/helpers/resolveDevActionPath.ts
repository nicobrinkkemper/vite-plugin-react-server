import { dirname, join } from "node:path";
import { isPathWithin } from "./isPathWithin.js";

/**
 * The file a dev server-action path names, or null when it is outside what the
 * project may load. The path is client-supplied, and `join` collapses `../`.
 *
 * Inside the project root it is root-relative. A monorepo installs dependencies
 * above the root (`mono/node_modules` for `mono/apps/web`); such a module's id
 * is its absolute path without the leading slash, accepted only inside the
 * `node_modules` of a directory above the root, where Node resolves the
 * project's own imports.
 */
export function resolveDevActionPath(
  projectRoot: string,
  actionPath: string
): string | null {
  const absolute = /^\/?[A-Za-z]:[\\/]/.test(actionPath)
    ? join(actionPath.replace(/^\//, ""))
    : join("/", actionPath);
  for (
    let dir = dirname(projectRoot);
    dir !== dirname(dir);
    dir = dirname(dir)
  ) {
    if (isPathWithin(join(dir, "node_modules"), absolute)) return absolute;
  }
  const fullPath = join(projectRoot, actionPath);
  return isPathWithin(projectRoot, fullPath) ? fullPath : null;
}
