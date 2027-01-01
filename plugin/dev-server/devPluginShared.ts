import { readFileSync, statSync, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { detectClientModule } from "react-server-loader/directives";
import type { ServerResponse } from "node:http";
import type { ViteDevServer } from "vite";
import type { AutoDiscoveredFiles, ResolvedUserOptions } from "../types.js";
import type { RouteTree } from "../router/fileRouter.js";
import { matchRoutes, normalizePathForMatch } from "../router/matchRoute.js";
import { OUTCOME, OUTCOME_HEADER } from "../utils/outcomeHeader.js";
import { routeToURL } from "../utils/routeToURL.js";

/**
 * An empty AutoDiscoveredFiles. Both dev-server plugins (server + client) hand
 * this to configureReactServer at configureServer time; the real auto-discovery
 * happens later via configResolved. Kept in one place so the shape can't drift
 * between the two plugins.
 */
export function emptyAutoDiscoveredFiles(): AutoDiscoveredFiles {
  return {
    propsMap: new Map(),
    pageMap: new Map(),
    rootMap: new Map(),
    htmlMap: new Map(),
    routeMap: new Map(),
    urlMap: new Map(),
    errors: [],
    workerPaths: {},
    serverEntry: null,
    clientEntry: {},
    clientInputs: {},
    staticInputs: {},
    serverInputs: {},
    // staticManifest removed from AutoDiscoveredFiles
    serverActions: {},
  };
}

const NOT_FOUND_ROUTE = "/404";

/**
 * A dev flight request for a url the scanned route tree has no route for is
 * answered the way a host answers a path the static build never wrote: with
 * a 404. When the app has a /404 route the request is pointed at it, so the
 * caller renders that route's flight as the body and the client router can
 * show it. Without one the response is a plain "Not Found" and the return
 * value is false: the request is answered. An app without a scanned route
 * tree leaves every url to its Page resolver.
 */
export function routeUnmatchedDevRequest(
  info: { route: string; url: string },
  res: ServerResponse,
  userOptions: Pick<
    ResolvedUserOptions,
    "routeTree" | "routePatterns" | "stripHtmlSuffix" | "build"
  > & { moduleBaseURL: string }
): boolean {
  const { routeTree, routePatterns = [], build } = userOptions;
  const matches = (route: string) =>
    matchRoutes(
      routePatterns,
      normalizePathForMatch(route, build.rscOutputPath, userOptions.stripHtmlSuffix)
    ) !== null;
  if (!routeTree || matches(info.route)) return true;
  res.statusCode = 404;
  if (!matches(NOT_FOUND_ROUTE)) {
    res.end("Not Found");
    return false;
  }
  res.setHeader(OUTCOME_HEADER, OUTCOME.notFound);
  info.route = NOT_FOUND_ROUTE;
  info.url = routeToURL(
    NOT_FOUND_ROUTE,
    userOptions.moduleBaseURL,
    build.rscOutputPath
  );
  return true;
}

/**
 * Is `file` a "use client" source module — a JS/TS source whose contents carry a
 * client directive? Both dev plugins use this in `hotUpdate` to let Vite own
 * client-side HMR (Fast Refresh / reload) for client components rather than
 * routing the change through the RSC refetch / worker-invalidation path.
 */
export function isClientModuleFile(file: string): boolean {
  if (
    !(
      file.endsWith(".tsx") ||
      file.endsWith(".ts") ||
      file.endsWith(".jsx") ||
      file.endsWith(".js")
    )
  ) {
    return false;
  }
  try {
    const source = readFileSync(file, "utf-8");
    return detectClientModule({ source, moduleId: file });
  } catch {
    return false;
  }
}

/**
 * The dev document's transport hint, shared by both dev plugins.
 *
 * With transport:"webpack" the dev server produces webpack-flavored flight,
 * and the (transport-agnostic) client entry picks its flight client off
 * `self.__vprsFlightTransport` — the same inline hint the baked pair's
 * documents carry (see createEdgeRequestHandler). Vite serves the dev
 * document itself, so the hint rides in via transformIndexHtml; a classic
 * inline script in <head> runs during parse, strictly before any module —
 * the client entry can never read the flag too early.
 *
 * Returns undefined on the default esm transport: no tag, byte-for-byte
 * today's document.
 */
export function devFlightTransportTags(
  userOptions: Pick<import("../types.js").ResolvedUserOptions, "transport">
):
  | { tag: string; children: string; injectTo: "head-prepend" }[]
  | undefined {
  if (userOptions.transport !== "webpack") return undefined;
  return [
    {
      tag: "script",
      children: 'self.__vprsFlightTransport="webpack";',
      injectTo: "head-prepend",
    },
  ];
}

/**
 * Lets React Refresh see through the lazy a flight wraps a client component in.
 *
 * Once Fast Refresh has updated a component, a later flight still names the
 * module first loaded. React Refresh knows the two are one component, but looks
 * them up by function while the flight's element holds a new lazy around it, so
 * React remounts the component and its state is lost. Resolving the lazy before
 * the lookup keeps it mounted.
 *
 * React takes its refresh handler through the DevTools hook when react-dom
 * loads; a classic inline script gets there before any module. The hook it
 * creates when there is none has the shape `@react-refresh` itself creates.
 */
const REFRESH_THROUGH_LAZY = `(() => {
  let id = 0;
  const hook = (self.__REACT_DEVTOOLS_GLOBAL_HOOK__ ??= {
    renderers: new Map(),
    supportsFiber: true,
    inject: () => id++,
    onScheduleFiberRoot() {},
    onCommitFiberRoot() {},
    onCommitFiberUnmount() {},
  });
  const LAZY = Symbol.for("react.lazy");
  const unwrap = (type) => {
    if (type?.$$typeof !== LAZY) return type;
    try { return type._init(type._payload); } catch { return type; }
  };
  const inject = hook.inject;
  hook.inject = function (renderer) {
    const set = renderer.setRefreshHandler;
    if (typeof set === "function") {
      renderer.setRefreshHandler = (resolve) =>
        set(resolve && ((type) => resolve(unwrap(type))));
    }
    return inject.apply(this, arguments);
  };
})();`;

/** The tag for {@link REFRESH_THROUGH_LAZY}; none without a Fast Refresh plugin. */
export function devRefreshTags(
  server: { config: { plugins: readonly { name: string }[] } } | undefined
): { tag: string; children: string; injectTo: "head-prepend" }[] {
  const hasFastRefresh = server?.config.plugins.some((plugin) =>
    plugin.name.startsWith("vite:react")
  );
  return hasFastRefresh
    ? [{ tag: "script", children: REFRESH_THROUGH_LAZY, injectTo: "head-prepend" }]
    : [];
}

/**
 * Split a css file's client-graph modules into the ones Vite's native css
 * HMR can actually hot-swap: nodes with a JS importer other than the file
 * itself (a "use client" component importing the stylesheet). A
 * server-collected stylesheet served as <link> also gets client-graph nodes
 * from the browser's fetch (the url node and its ?direct twin) with no such
 * importer — letting those ride into propagation dead-ends Vite into a full
 * page reload, wiping the client state the refetch + link cache-bust path
 * exists to preserve. Returning ONLY the swappable modules from `hotUpdate`
 * keeps both worlds: genuinely client-imported css hot-swaps in place, the
 * link-delivered copy cache-busts via the kind:"css" event, and nothing
 * dead-ends.
 */
// deno-lint-ignore no-explicit-any — callers hand Vite's EnvironmentModuleNode
// (or the legacy ModuleNode) through an untyped hook ctx; the filter only
// touches `importers` and must return the SAME nodes for Vite to propagate.
export const clientOwnedCssModules = <M,>(
  modules: M[] | undefined,
  cssFile: string
): M[] =>
  (modules ?? []).filter((m) =>
    [...(((m as { importers?: Set<unknown> }).importers ?? []) as Set<{ file?: string | null; id?: string | null }>)].some(
      (imp) => {
        const impFile = (imp?.file ?? imp?.id ?? "").split("?")[0];
        return !!impFile && impFile !== cssFile;
      }
    )
  );

type ServerGraphLookup = {
  environments?: Record<
    string,
    { moduleGraph?: { getModulesByFile(file: string): Set<unknown> | undefined } } | undefined
  >;
};

/**
 * True when the server environment's module graph imports `file`. Content
 * the server tree reads without a script extension, or from outside the
 * module base (markdown through `?raw` globs, JSON data), never matches the
 * path/extension heuristics in the hotUpdate hooks; the graph knows exactly
 * what the last render pulled in. node_modules stay out so a dependency's
 * own churn does not refetch every open page.
 */
export function isServerGraphFile(
  server: ServerGraphLookup | undefined,
  file: string,
): boolean {
  if (!server || file.includes("/node_modules/")) return false;
  const mods = server.environments?.["server"]?.moduleGraph?.getModulesByFile(file);
  return !!mods && mods.size > 0;
}

type RouteTreeWatchServer = {
  watcher: {
    on(event: "add" | "unlink", cb: (file: string) => void): unknown;
    on(event: "ready", cb: () => void): unknown;
  };
  httpServer?: { once(event: "listening" | "close", cb: () => void): unknown } | null;
  restart(): Promise<void>;
  config: { logger: { info(msg: string): void; error(msg: string): void } };
};

/**
 * Keep the `routes` table in step with the route tree while the dev server
 * runs. The table is a scan of the tree; every route file added or removed
 * rescans it, synchronously, before Vite's own hot update for the file runs
 * (the watcher calls listeners at once, Vite's handler after an await):
 *
 * - The table's resolvers (Page, props, layouts) switch to the new scan, and
 *   the per-url page/props resolutions the dev server cached are dropped.
 *   Vite's hot update for the file then runs as for any other module (server
 *   and client graphs invalidated, client HMR), and the dev plugins'
 *   `hotUpdate` sends the flight refetch, so the open page updates in place.
 * - When a route appeared or disappeared, config derived from the route list
 *   at resolve time (build inputs) is stale too, so the server restarts as
 *   well. Plugin instances passed inline survive a restart and keep this
 *   table, so every change rescans, including one that lands while a restart
 *   is pending; only the restart itself is coalesced.
 *
 * A restart swaps servers in steps, and a route change can land in any of
 * them: seen by the old watcher while `restart()` would only return the run
 * in flight, seen by the new watcher before the swap, when `restart()` would
 * start a second run beside the first, or by neither (the old one closes
 * first, the new one's initial scan takes the file in silently). So a server
 * compares the table with the route set it was configured from, not with the
 * last scan, and restarts only once it listens; until then the restart stays
 * owed. It rescans when it listens and on every `ready` of its watcher, in
 * either order: chokidar can emit `ready` more than once, the first time
 * before its scan is done. Without an http server (middleware mode) nothing
 * marks the end of a swap, so it restarts at once.
 *
 * Edits need nothing here: the file set is unchanged and HMR reloads the
 * module.
 */
export function watchRouteTree(
  server: RouteTreeWatchServer,
  opts: {
    routeTree: RouteTree | undefined;
    autoDiscoveredFiles: Pick<AutoDiscoveredFiles, "urlMap">;
  },
): void {
  const { routeTree } = opts;
  if (!routeTree) return;
  const configuredFrom = routeTree.routeSetVersion();
  let listening = !server.httpServer;
  let pendingRestart: ReturnType<typeof setTimeout> | undefined;
  const rescan = (cause: string) => {
    try {
      routeTree.rescan();
    } catch (error) {
      // A tree the scan rejects (two pages on one url) keeps the last good
      // table until it is fixed; a restart would not scan any differently.
      server.config.logger.error(
        `[vite-plugin-react-server] ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    opts.autoDiscoveredFiles.urlMap.clear();
    if (!listening || pendingRestart || routeTree.routeSetVersion() === configuredFrom) return;
    server.config.logger.info(
      `[vite-plugin-react-server] route added or removed (${cause}), restarting to rescan routes`,
    );
    // A burst (a folder moved in, several files saved at once) coalesces into
    // one restart.
    pendingRestart = setTimeout(() => {
      pendingRestart = undefined;
      server.restart().catch((error: unknown) => {
        server.config.logger.error(
          `[vite-plugin-react-server] restart failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, 50);
  };
  const onChange = (file: string) => {
    if (routeTree.isRouteFile(file)) rescan(file);
  };
  server.watcher.on("add", onChange);
  server.watcher.on("unlink", onChange);
  server.watcher.on("ready", () => rescan("while the server restarted"));
  server.httpServer?.once("listening", () => {
    listening = true;
    rescan("while the server restarted");
  });
  // The server that replaces this one owes the restart from here on.
  server.httpServer?.once("close", () => clearTimeout(pendingRestart));
}

/** Longer than the 50 ms for which chokidar mutes a file it just reported. */
const TRAILING_CHANGE_MS = 60;
/** How long an emptied file may take to get its content, and how often to look. */
const EMPTY_HOLD_MS = 50;
const EMPTY_POLL_MS = 5;

/**
 * Report every save once, the last one of a burst included.
 *
 * For 50 ms after a `change` chokidar drops every further change of that file,
 * without a trailing event, so a save that a formatter rewrites at once (or an
 * edit right after the page updated) would stay invisible until the next save.
 * Once the mute has passed, compare the file with what was reported and emit
 * the `change` that was dropped.
 *
 * Two things would make that a second event for one save:
 * - A plain write empties the file before it fills it, and chokidar can report
 *   the empty one. That event waits for the content, which also keeps anyone
 *   from serving the empty file.
 * - A polling watcher has no mute and reports a state found here again at its
 *   next poll. That repeat is dropped.
 */
export function watchTrailingChanges(server: {
  watcher: Pick<ViteDevServer["watcher"], "on" | "emit">;
}): void {
  const { watcher } = server;
  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  const held = new Set<string>();
  // States reported from here, which chokidar may still report itself.
  const reportedHere = new Map<string, Stats>();
  const read = (file: string) => stat(file).catch(() => undefined);
  // The macOS watcher reports a change without stats.
  const readNow = (file: string) => {
    try {
      return statSync(file);
    } catch {
      return undefined;
    }
  };
  const isSame = (a: Stats, b: Stats) =>
    a.mtimeMs === b.mtimeMs && a.size === b.size;
  const emit = watcher.emit.bind(watcher) as (
    event: string | symbol,
    ...args: unknown[]
  ) => boolean;

  const holdEmpty = async (file: string, empty: Stats) => {
    held.add(file);
    let now: Stats | undefined;
    const deadline = Date.now() + EMPTY_HOLD_MS;
    do {
      await new Promise<void>((done) => {
        setTimeout(done, EMPTY_POLL_MS).unref();
      });
      now = await read(file);
    } while (!now?.size && Date.now() < deadline);
    held.delete(file);
    const settled = now ?? empty;
    reportedHere.set(file, settled);
    emit("change", file, settled);
  };
  const report = (file: string, stats: Stats) => {
    if (held.has(file)) return;
    if (stats.size === 0) {
      void holdEmpty(file, stats);
      return;
    }
    emit("change", file, stats);
  };

  watcher.emit = ((event: string | symbol, ...args: unknown[]) => {
    if (event !== "change") return emit(event, ...args);
    const [file, reported] = args as [string, Stats | undefined];
    const stats = reported ?? readNow(file);
    if (!stats) return emit(event, ...args);
    const known = reportedHere.get(file);
    reportedHere.delete(file);
    if (!known || !isSame(known, stats)) report(file, stats);
    return true;
  }) as typeof watcher.emit;

  watcher.on("change", (file: string, reported?: Stats) => {
    clearTimeout(pending.get(file));
    const seen = reported ?? read(file);
    const timer = setTimeout(async () => {
      const [before, now] = [await seen, await read(file)];
      // A later event took over while the file was read.
      if (pending.get(file) !== timer) return;
      pending.delete(file);
      if (!before || !now || isSame(before, now)) return;
      reportedHere.set(file, now);
      report(file, now);
    }, TRAILING_CHANGE_MS);
    timer.unref();
    pending.set(file, timer);
  });
}

/**
 * True when a hot update adds or removes a route file. The server tree around
 * it changed even when the file is a `"use client"` module whose own update
 * Vite owns, so `hotUpdate` sends the flight refetch for it either way.
 */
export function isRouteTreeAddOrRemove(
  routeTree: RouteTree | undefined,
  ctx: { type?: string; file: string },
): boolean {
  return (
    !!routeTree &&
    (ctx.type === "create" || ctx.type === "delete") &&
    routeTree.isRouteFile(ctx.file)
  );
}

/**
 * Adds one line under the URLs Vite prints at startup. In dev `GET /` is the
 * HTML shell and the page renders once the browser has loaded the payload, so
 * a plain HTTP client (curl, a script, an agent) sees an empty document. The
 * line says so and names the payload URL of the root route, which such a
 * client can read instead.
 */
export function printPayloadUrlLine(
  server: {
    printUrls: () => void;
    resolvedUrls: { local: string[]; network: string[] } | null;
    config: {
      base: string;
      logger: { info: (message: string) => void };
      customLogger?: { info: (message: string) => void };
    };
  },
  rscOutputPath: string
): void {
  const printUrls = server.printUrls.bind(server);
  server.printUrls = () => {
    printUrls();
    // Vite's resolved URLs end with the base, slash included.
    const rootUrl =
      server.resolvedUrls?.local[0] ??
      server.resolvedUrls?.network[0] ??
      server.config.base;
    const logger = server.config.customLogger || server.config.logger;
    logger.info(
      `  \u279C  Pages render in the browser. Payload of /: ${rootUrl}${rscOutputPath}`
    );
  };
}
