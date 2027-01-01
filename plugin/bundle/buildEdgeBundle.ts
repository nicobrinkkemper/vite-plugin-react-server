import { build as viteBuild, type Logger } from "vite";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import type { ResolvedUserOptions } from "../types.js";
import { patternProbeUrl } from "../router/matchRoute.js";
import { DEFAULT_CONFIG } from "../config/defaults.js";
import { resolveModuleFromManifest } from "../helpers/resolveModuleFromManifest.js";
import { UNKNOWN_ROUTE_MARKER } from "../stream/unknownRoute.js";
import { buildWebpackClientManifest } from "./clientManifest.js";
import { buildConsumerBundle } from "./buildConsumerBundle.js";
import { hasDirectiveStatement } from "react-server-loader/directives";
import { parse as rslParse } from "react-server-loader";
import { transformTsSource } from "../loader/transformTsSource.js";
import { readdirSync, statSync } from "node:fs";

/** Resolve a package subpath's `react-server` export target to an absolute path. */
function reactServerExportTarget(
  reactDir: string,
  subpath: string
): string | null {
  try {
    const pkg = JSON.parse(
      readFileSync(join(reactDir, "package.json"), "utf8")
    ) as { exports?: Record<string, unknown> };
    const entry = pkg.exports?.[subpath];
    const rel =
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object"
        ? (entry as Record<string, string>)["react-server"]
        : undefined;
    return rel ? join(reactDir, rel) : null;
  } catch {
    return null;
  }
}


/**
 * Single-isolate edge bake (build.edge, on by default). Generates a flight-
 * producer entry over the already-transformed server build (`dist/server`) and
 * bundles it into a single-isolate rsc bundle (`dist/server-edge`) with React
 * INLINED, so it runs on an edge runtime with no worker_threads and no runtime
 * `--conditions`.
 *
 * Two resolve.alias redirects do the work (alias redirects the PATH before
 * export-condition matching, so even the vendored CJS `require('react')` — which
 * ignores Vite's resolve.conditions — is caught):
 *   - the react-server subpaths ({@link DEFAULT_CONFIG.EDGE.reactServerSubpaths})
 *     → their `react-server` export targets (derived from react's own package
 *     `exports`), so the bundle bakes SERVER React without a process-level
 *     `--conditions react-server` (which would break the client render that runs
 *     in the same isolate).
 *   - the vendored `server.node` transport → `server.edge` (Web streams), so the
 *     edge bundle carries no `node:*` from the Node transport.
 *
 * Bundles through Vite's own `build()` — not a separate bundler — so it rides
 * Vite's internal transformer (esbuild today, Oxc/Rolldown later). The default
 * worker-based `dist/server` build is untouched; this is additive.
 */
export async function buildEdgeBundle(opts: {
  userOptions: ResolvedUserOptions;
  projectRoot: string;
  logger: Logger;
  /** Vite's declared base: the path the routes are served under. */
  viteBase?: string;
}): Promise<void> {
  const { userOptions, projectRoot, logger, viteBase } = opts;
  if (!userOptions.build.edge.enabled) return;

  const tag = "[build.edge]";
  const bakeStart = performance.now();
  const outRoot = join(projectRoot, userOptions.build.outDir);
  const serverDir = join(outRoot, userOptions.build.server);
  const edgeDir = join(
    outRoot,
    userOptions.build.edge.outDir ?? DEFAULT_CONFIG.BUILD.edge.outDir
  );

  if (!existsSync(serverDir)) {
    logger.warn(`${tag} server build dir not found at ${serverDir}; skipping`);
    return;
  }

  // Resolve the page + props built files from the server manifest.
  const manifestPath = join(serverDir, ".vite/manifest.json");
  if (!existsSync(manifestPath)) {
    logger.warn(`${tag} no server manifest at ${manifestPath}; skipping`);
    return;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  // Collect the built stylesheets so the document producer defaults `globalCss`
  // — the Html component renders them via <Css> as react-dom precedence-hoisted
  // <link>s in <head>. Without this the edge document render ships UNSTYLED (the
  // SSG scans CSS per page; the single-isolate edge render had no equivalent, so
  // consumers had to rebuild the CSS map by hand). The static manifest is the
  // canonical browser manifest — it includes HTML-entry CSS (e.g. a globals.css
  // the client entry imports) that the SSR client manifest omits. Hrefs are
  // root-absolute, matching how the built client assets are served.
  const bakedGlobalCss: Array<Record<string, string>> = [];
  // Prefix baked hrefs with the configured base so a non-root deploy
  // (base: "/app/") emits <link href="/app/assets/…">, not a root-absolute
  // "/assets/…" the browser can't find. Root base ("/") is the no-op default.
  const baseUrl = userOptions.moduleBaseURL ?? "/";
  const withBase = (css: string): string =>
    baseUrl === "/" ? "/" + css : baseUrl.replace(/\/$/, "") + "/" + css;
  const staticManifestPath = join(
    outRoot,
    userOptions.build.static,
    ".vite/manifest.json"
  );
  // The browser's bootstrap module, baked from the same manifest. Its name is
  // content-hashed, so it is only knowable from the build — and a server that
  // reads it back out of `.vite/manifest.json` at runtime forces every deploy to
  // ship that dot-directory to the function, which some platforms decline to do
  // (Vercel's includeFiles glob skips dot-dirs, and its tracer won't follow a
  // JSON import). Baking it into the bundle the server already imports removes
  // the runtime read, so there is nothing extra to ship.
  let bakedBootstrapModules: string[] = [];
  if (existsSync(staticManifestPath)) {
    const staticManifest = JSON.parse(readFileSync(staticManifestPath, "utf8"));
    const seen = new Set<string>();
    for (const entry of Object.values(
      staticManifest as Record<string, { css?: string[] } | undefined>
    )) {
      for (const css of entry?.css ?? []) {
        if (seen.has(css)) continue;
        seen.add(css);
        bakedGlobalCss.push({
          as: "link",
          rel: "stylesheet",
          href: withBase(css),
          id: css,
          precedence: "high",
        });
      }
    }
    if (bakedGlobalCss.length && userOptions.verbose) {
      logger.info(
        `${tag} baking ${bakedGlobalCss.length} stylesheet(s) into the document producer's default globalCss`
      );
    }
    // The static build keys the browser bootstrap under the HTML input — that
    // entry is the bundled client entry (startClient).
    const entryFile = (
      staticManifest as Record<string, { file?: string } | undefined>
    )[userOptions.build.htmlOutputPath ?? DEFAULT_CONFIG.BUILD.htmlOutputPath]
      ?.file;
    if (entryFile) {
      bakedBootstrapModules = [withBase(entryFile)];
      if (userOptions.verbose) {
        logger.info(`${tag} baking client entry ${entryFile} as bootstrapModules`);
      }
    } else {
      // Not fatal: a consumer can still pass bootstrapModules explicitly. But
      // without one the document renders and never hydrates, which looks like a
      // render bug rather than a missing entry — so say so here.
      logger.warn(
        `${tag} no HTML entry in the static manifest; the baked bootstrapModules ` +
          `will be empty and the edge document will not hydrate unless the ` +
          `handler is given bootstrapModules explicitly`
      );
    }
  }

  // Where the built client (ssr) bundle sits RELATIVE to the edge bundle, so the
  // handler can resolve client references without being told a path. Resolved
  // from import.meta.url at runtime rather than baked absolute: the build machine
  // and the deploy have different roots, and process.cwd() differs between a
  // local `node server.mjs` and a platform function's task root. The relative
  // layout is the one thing that holds across all of them.
  const clientDir = join(outRoot, userOptions.build.client);
  const relClientFromEdge =
    relative(edgeDir, clientDir).split(sep).join("/") || ".";

  // The webpack-shaped client manifest (hosted id -> {id, chunks, name}),
  // baked and exported so no runtime ever reads `.vite/manifest.json` (same
  // reasoning as the baked bootstrapModules above).
  //
  // The `chunks` arrays are what the BROWSER preloads, so they must name
  // browser-servable files: derive from the STATIC build's manifest (the
  // browser tree). The SSR decode ignores them — it imports only the module's
  // own hosted id off dist/client, whose relative imports Node resolves
  // transitively. The two trees share the hosted id itself (same hash
  // policy), which is what keys the payload either way. Fall back to the
  // client (ssr) manifest only when no static build exists.
  let bakedClientManifest: Record<string, unknown> = {};
  const clientManifestPath = join(clientDir, ".vite/manifest.json");
  const manifestSourcePath = existsSync(staticManifestPath)
    ? staticManifestPath
    : clientManifestPath;
  if (existsSync(manifestSourcePath)) {
    bakedClientManifest = buildWebpackClientManifest(
      JSON.parse(readFileSync(manifestSourcePath, "utf8")),
      userOptions.moduleBasePath ?? ""
    );
    const count = Object.keys(bakedClientManifest).length;
    if (count > 0 && userOptions.verbose) {
      logger.info(`${tag} baking webpack client manifest over ${count} module(s)`);
    }
  } else {
    logger.warn(
      `${tag} no manifest at ${manifestSourcePath}; the baked ` +
        `${DEFAULT_CONFIG.EDGE.clientManifestExport} export will be empty`
    );
  }

  // Enumerate every prerendered route. Post-build, build.pages already lists
  // all URLs (the SSG just rendered them) and every page module is in
  // dist/server — so we CALL the (possibly functional) Page/props router for
  // each URL to map the route to its built module. No need to understand the
  // router: a closed enumeration over what the build already produced.
  const rawPages = userOptions.build.pages;
  const urls: string[] = Array.isArray(rawPages)
    ? rawPages
    : typeof rawPages === "function"
    ? // Resolved build.pages is a nullary thunk (resolveOptions wraps any
      // `(routerPages) => …` transform), so the no-arg call is sound.
      await (rawPages as () => Promise<string[]> | string[])()
    : await rawPages;

  const routeSource = (opt: unknown, url: string): unknown =>
    typeof opt === "function" ? (opt as (u: string) => unknown)(url) : opt;

  // Map a source module to its built file via vprs's canonical manifest
  // resolver (the same one the RSC worker + build loaders use — honors the
  // normalizer and the moduleBase prefix), returning the absolute built path.
  const resolveBuilt = (src: unknown): string | null => {
    if (typeof src !== "string") return null;
    const { resolvedPath } = resolveModuleFromManifest({
      moduleId: src,
      normalizer: userOptions.normalizer,
      manifest,
      moduleBase: userOptions.moduleBase,
      preserveModulesRoot: userOptions.build.preserveModulesRoot,
      projectRoot,
      buildOutDir: userOptions.build.outDir,
      buildServerDir: userOptions.build.server,
      verbose: userOptions.verbose,
      logger,
    });
    return resolvedPath;
  };

  // Static namespace imports of each built module, deduped by file. The loader
  // resolvePageAndProps calls is a dictionary lookup over these — a closed
  // manifest, no runtime import().
  const importLines: string[] = [];
  const idByFile = new Map<string, string>();
  const nsFor = (absPath: string): string => {
    let id = idByFile.get(absPath);
    if (!id) {
      id = `M${idByFile.size}`;
      idByFile.set(absPath, id);
      importLines.push(`import * as ${id} from ${JSON.stringify(absPath)};`);
    }
    return id;
  };

  // Resolve one route's Page/props to built modules and emit its baked
  // `{ key: { pagePath, propsPath, modules } }` line — shared by the enumerated
  // (exact-url) and dynamic (pattern) maps. Returns null when the built modules
  // can't be resolved.
  const routeEntryLine = async (
    key: string,
    resolveUrl: string
  ): Promise<string | null> => {
    // UrlOpt resolvers may be async (Promise<string>) — the esm SSG path
    // awaits them, and so must the bake, or every route of an async-resolver
    // app is silently omitted and the pair never emits.
    const pageSrc = await routeSource(userOptions.Page, resolveUrl);
    const propsSrc = await routeSource(userOptions.props, resolveUrl);
    const pageAbs = resolveBuilt(pageSrc);
    // Props are optional by contract: a route may have a page.tsx with no
    // sibling props file (fileRouter returns undefined). Only a MISSING page
    // disqualifies the route; a props-less route bakes without a props module
    // and renders with empty props — the same rule as the static build.
    const propsAbs =
      typeof propsSrc === "string" ? resolveBuilt(propsSrc) : undefined;
    if (typeof pageSrc !== "string" || !pageAbs) {
      return null;
    }
    if (typeof propsSrc === "string" && !propsAbs) {
      return null;
    }
    // Bake this route's `route.tsx` layout chain: each layer's component (and
    // shared props) module is added to the closed `modules` dictionary keyed by
    // src path, and a `layouts: [{ component, props }]` array is emitted so the
    // edge folds the nested tree via resolveLayoutChain. A layer whose built
    // module can't be resolved is skipped (the page still renders).
    const moduleParts = [`${JSON.stringify(pageSrc)}: ${nsFor(pageAbs)}`];
    if (typeof propsSrc === "string" && propsAbs) {
      moduleParts.push(`${JSON.stringify(propsSrc)}: ${nsFor(propsAbs)}`);
    }
    const layoutParts: string[] = [];
    for (const layer of userOptions.layoutsResolver?.(resolveUrl) ?? []) {
      // Bake every module the layer carries (layout component, shared props,
      // error/loading boundaries, head). A field whose built module can't be
      // resolved is dropped with a warning; the layer survives if any field
      // resolved (a boundaries-only layer has no component at all).
      const fieldParts: string[] = [];
      for (const [field, src] of [
        ["component", layer.component],
        ["props", layer.props],
        ["error", layer.error],
        ["loading", layer.loading],
        ["head", layer.head],
      ] as const) {
        if (typeof src !== "string") continue;
        const abs = resolveBuilt(src);
        if (!abs) {
          logger.warn(
            `${tag} could not resolve built ${field} module ${src} for route ${key}; dropping that field`
          );
          continue;
        }
        moduleParts.push(`${JSON.stringify(src)}: ${nsFor(abs)}`);
        fieldParts.push(`${field}: ${JSON.stringify(src)}`);
      }
      if (fieldParts.length) {
        layoutParts.push(`{ ${fieldParts.join(", ")} }`);
      }
    }
    const layoutsField = layoutParts.length
      ? `, layouts: [${layoutParts.join(", ")}]`
      : "";
    const propsPathField =
      typeof propsSrc === "string"
        ? `, propsPath: ${JSON.stringify(propsSrc)}`
        : "";
    return `  ${JSON.stringify(key)}: { pagePath: ${JSON.stringify(
      pageSrc
    )}${propsPathField}, modules: { ${moduleParts.join(
      ", "
    )} }${layoutsField} },`;
  };

  // Enumerated routes → exact-url map (the flash-free prerendered set).
  const routeLines: string[] = [];
  for (const url of urls ?? []) {
    const line = await routeEntryLine(url, url);
    if (line) routeLines.push(line);
    else
      logger.warn(
        `${tag} could not resolve built Page/props for route ${url}; omitting`
      );
  }

  // Dynamic routes → pattern map: bake each route pattern's modules once
  // (identical for every concrete id) so the edge renders an UNENUMERATED url
  // (any `/profile/<id>`) by matching ROUTE_PATTERNS at request time, not only
  // the getStaticPaths-enumerated set. `patternProbeUrl` (passed the full
  // pattern list so a catch-all disambiguates from a named sibling) resolves
  // each pattern to its module via the same functional router the enumerated
  // pass uses.
  const patternRouteLines: string[] = [];
  for (const pattern of userOptions.routePatterns ?? []) {
    const line = await routeEntryLine(
      pattern,
      patternProbeUrl(pattern, userOptions.routePatterns)
    );
    if (line) patternRouteLines.push(line);
    else
      logger.warn(
        `${tag} could not resolve built Page/props for dynamic route ${pattern}; ` +
          `it will 404 at request time; omitting`
      );
  }

  // Skip only when NEITHER an enumerated nor a dynamic route resolved — a
  // fully-dynamic app (only `$` routes, no prerendered pages) still needs the
  // edge bundle to serve its per-request routes.
  if (routeLines.length === 0 && patternRouteLines.length === 0) {
    logger.warn(`${tag} no routes resolved from build.pages or routePatterns; skipping`);
    return;
  }

  // Resolve React's react-server entries + the vendored Web transport, relative
  // to the consumer project (the same react the build used).
  const projectRequire = createRequire(join(projectRoot, "package.json"));
  const reactDir = dirname(projectRequire.resolve("react/package.json"));
  // react-server-loader is vprs's OWN dependency, not the consumer's. A
  // registry install hoists it into the consumer's node_modules so the
  // consumer-rooted resolve finds it, but a `file:`-linked vprs (the
  // releasing-doc verification flow) keeps its deps in its own node_modules —
  // npm does not install a link's transitive deps into the consumer. Resolve
  // from the consumer first (keeps the hoisted copy authoritative), fall back
  // to vprs's own installation.
  const selfRequire = createRequire(import.meta.url);
  const resolveRsl = (id: string): string => {
    try {
      return projectRequire.resolve(id);
    } catch {
      return selfRequire.resolve(id);
    }
  };
  const serverEdge = resolveRsl("react-server-loader/server.edge");
  const serverNode = resolveRsl("react-server-loader/server.node");

  // Which RSC transport the bundle renders through. The transformed modules in
  // dist/server import the esm transport by ABSOLUTE path (their register*
  // calls), so re-transporting the whole baked graph is one alias entry: both
  // esm server entries collapse onto the chosen flight server. The register*
  // signatures are identical across the two transports (same flight core);
  // what changes is reference RESOLUTION — open import(moduleBaseURL + id) on
  // esm vs the baked closed client manifest on webpack.
  const transport = userOptions.build.edge.transport;
  const flightServerEntry =
    transport === "webpack"
      ? resolveRsl("react-server-loader/webpack/server.edge")
      : serverEdge;

  // Webpack bakes only: stub the `node:` modules whose only reachable uses are
  // dead disk-fallback branches (the baked entry always supplies its own
  // resolver) — even a lazy `import("node:path")` is a specifier bundlers
  // resolve statically, and one is enough to fail a Workers build of an
  // otherwise Node-free bundle. See nodeStub.ts. The esm bake keeps them
  // external: it is a Node bundle whose graph can carry modules that use
  // node:path for real (the demo's action gate bakes the static file server,
  // whose `extname` is live at request time).
  const nodeStub = join(
    dirname(fileURLToPath(import.meta.url)),
    "nodeStub.js"
  );
  // The transport master switch. dist/server modules import the transport by
  // its BARE canonical specifier (react-server-dom-esm/server.node — the
  // vendor alias externalizes it that way, keeping artifacts free of
  // machine-absolute paths), so the bare keys re-transport the whole baked
  // graph; the resolved-path keys cover dists built by older vprs versions
  // that stamped the absolute vendored path.
  const alias: Record<string, string> = {
    "react-server-dom-esm/server.node": flightServerEntry,
    "react-server-dom-esm/server": flightServerEntry,
    [serverNode]: flightServerEntry,
    ...(transport === "webpack"
      ? {
          "react-server-dom-esm/server.edge": flightServerEntry,
          [serverEdge]: flightServerEntry,
          "node:fs/promises": nodeStub,
          "node:path": nodeStub,
        }
      : {}),
  };
  for (const subpath of DEFAULT_CONFIG.EDGE.reactServerSubpaths) {
    const target = reactServerExportTarget(reactDir, subpath);
    if (!target) {
      logger.warn(
        `${tag} react has no 'react-server' export for "${subpath}"; skipping`
      );
      return;
    }
    // alias key: "." → "react", "./jsx-runtime" → "react/jsx-runtime"
    const key = subpath === "." ? "react" : `react/${subpath.slice(2)}`;
    alias[key] = target;
  }

  // Generate a router-aware flight-producer entry. Rather than re-implement
  // props resolution, it routes through vprs's canonical resolvePageAndProps
  // (the same helper dev/SSG use — handles props-as-function/class/async, the
  // props-in-page-module fallback, the {url} default, errors), so the edge
  // render does not diverge. moduleBasePath/URL come from the user config (the
  // SSG used the same), so client-reference ids align with the ssr bundle the
  // runtime points moduleBaseURL at.
  const {
    entryFileName,
    flightExport,
    documentExport,
    actionExport,
    bootstrapExport,
    clientBaseExport,
    clientManifestExport,
  } = DEFAULT_CONFIG.EDGE;
  const pageExport = userOptions.pageExportName ?? "Page";
  const propsExport = userOptions.propsExportName ?? "props";
  const layoutExport = userOptions.layoutExportName ?? "Layout";
  const moduleBase = userOptions.moduleBase ?? "";
  const moduleBasePath = userOptions.moduleBasePath ?? "";
  const moduleBaseURL = userOptions.moduleBaseURL ?? "/";
  // resolvePageAndProps + createElementWithReact live beside this module in the
  // SAME installed vprs. createElementWithReact is the canonical composer the
  // static build uses — reusing it keeps the edge document tree byte-identical
  // (no hydration mismatch).
  const here = dirname(fileURLToPath(import.meta.url));
  const resolveHelper = join(here, "../helpers/resolvePageAndProps.js");
  const elementHelper = join(here, "../helpers/createElementWithReact.js");
  const actionHelper = join(here, "../helpers/handleServerAction.server.js");
  const gateHelper = join(here, "../references/createSealedServerReferenceGate.server.js");
  const refuseHelper = join(here, "../stream/refuseServerReferences.js");
  const matchRouteHelper = join(here, "../router/matchRoute.js");

  // Resolve the Html + Root components for the full-document flight. A configured
  // `Html`/`Root` string resolves to its built module (export named by
  // html/rootExportName); otherwise the bundled defaults. A functional
  // Html/Root (per-url) is uncommon here and falls back to the default with a
  // warning — document mode wants one document shell.
  const htmlExport = userOptions.htmlExportName ?? "Html";
  const rootExport = userOptions.rootExportName ?? "Root";
  const resolveComponent = (
    opt: unknown,
    exportName: string,
    defaultFile: string,
    defaultExport: string
  ): { abs: string; exportName: string } => {
    if (typeof opt === "string") {
      const abs = resolveBuilt(opt);
      if (abs) return { abs, exportName };
      logger.warn(`${tag} could not resolve built component "${opt}"; using default`);
    } else if (typeof opt === "function") {
      logger.warn(`${tag} functional Html/Root not supported in document mode; using default`);
    }
    return { abs: join(here, defaultFile), exportName: defaultExport };
  };
  const htmlComp = resolveComponent(userOptions.Html, htmlExport, "../components/html.js", "Html");
  const rootComp = resolveComponent(userOptions.Root, rootExport, "../components/root.js", "Root");

  const htmlNs = nsFor(htmlComp.abs);
  const rootNs = nsFor(rootComp.abs);

  // Enumerate server-action modules from the server manifest (the sealed-gate
  // allowlist), baked so the gate resolves them without a disk import (and
  // thus no `react-server` condition at runtime).
  //
  // The DIRECTIVE is the source of truth for membership: a module is gated
  // when its SOURCE carries a top-of-file `"use server"` — exactly the set the
  // build REGISTERED as server references. Keying membership off the
  // `.server.` FILENAME convention alone diverged the gate from the flight
  // layer: a directive-marked module with any other name was registered,
  // serialized into payloads, then rejected at the trust boundary at runtime
  // ("Unknown server reference"). The filename pattern survives only as a
  // fallback for manifest keys whose source is no longer readable; a name
  // never gates what the directive didn't, and a directive-less module's
  // exports carry no reference tag so gating one adds nothing.
  const actionKeyRe = new RegExp(DEFAULT_CONFIG.EDGE.actionKeyPattern);
  // Mirrors the TRANSFORMER's own gate: strip TS/JSX with the running
  // Vite's transform (raw TS does not parse under rsl's JS-only grammar),
  // then scan for a REAL directive statement — module prologue or any
  // function body, quoted strings and comments rejected. Answering from the
  // same scanner the transform used is what keeps gate membership equal to
  // what the build registered.
  const isServerDirectiveSource = async (
    srcAbs: string
  ): Promise<boolean | null> => {
    if (!existsSync(srcAbs)) return null; // unknowable — caller falls back
    try {
      const source = readFileSync(srcAbs, "utf8");
      if (!source.includes("use server")) return false; // cheap pre-filter
      const lang = /\.[cm]?tsx$|\.jsx$/.test(srcAbs) ? "tsx" : "ts";
      const { code } = await transformTsSource(source, srcAbs, lang);
      return hasDirectiveStatement(
        rslParse(code).ast as never,
        "use server"
      );
    } catch {
      return null;
    }
  };
  const actionEntries: { key: string; file: string; ns: string }[] = [];
  const gatedKeys = new Set<string>();
  for (const [key, entry] of Object.entries(
    manifest as Record<string, { file?: string } | undefined>
  )) {
    if (!entry?.file) continue;
    const abs = join(serverDir, entry.file);
    if (!existsSync(abs)) continue;
    const byDirective = await isServerDirectiveSource(join(projectRoot, key));
    const isAction = byDirective ?? actionKeyRe.test(key);
    if (!isAction) continue;
    actionEntries.push({ key, file: entry.file, ns: nsFor(abs) });
    gatedKeys.add(key);
  }

  // A `"use server"` module the server build never reached CANNOT be gated —
  // nothing registered it, so its actions fail at runtime with an opaque
  // "Unknown server reference". Say so at build time, naming each module and
  // the fix (reach it from server code: a page, props, layout, or another
  // action module). Bounded walk, same spirit as the unwired-layouts scan.
  {
    const moduleBaseDir = join(projectRoot, userOptions.moduleBase || "src");
    const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".vite"]);
    const SOURCE_RE = /\.[cm]?[jt]sx?$/;
    const candidates: string[] = [];
    const walk = (dir: string, depth: number): void => {
      if (depth > 8 || candidates.length > 2000) return;
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
        const abs = join(dir, name);
        let st;
        try {
          st = statSync(abs);
        } catch {
          continue;
        }
        if (st.isDirectory()) walk(abs, depth + 1);
        else if (SOURCE_RE.test(name)) candidates.push(abs);
      }
    };
    walk(moduleBaseDir, 0);
    const ungated: string[] = [];
    for (const abs of candidates) {
      const rel = relative(projectRoot, abs).split(sep).join("/");
      if (gatedKeys.has(rel)) continue;
      if ((await isServerDirectiveSource(abs)) === true) ungated.push(rel);
    }
    if (ungated.length > 0) {
      logger.warn(
        `${tag} ${ungated.length} "use server" module(s) are NOT in the sealed ` +
          `action gate because the server build never reached them: ` +
          `${ungated.join(", ")}. Import each from server code (a page, ` +
          `props, layout, or another action module) — until then its actions ` +
          `fail at runtime with 'Unknown server reference'.`
      );
    }
  }
  const actionDictLines = actionEntries.map(
    (a) => `  ${JSON.stringify(a.key)}: ${a.ns},`
  );
  const actionManifestLines = actionEntries.map(
    (a) => `  ${JSON.stringify(a.key)}: { file: ${JSON.stringify(a.file)} },`
  );
  if (actionEntries.length > 0 && userOptions.verbose) {
    logger.info(
      `${tag} baking server-action gate over ${actionEntries.length} module(s): ${actionEntries
        .map((a) => a.key)
        .join(", ")}`
    );
  }

  // The flight render's second argument is the transport's resolution input:
  // esm takes the module base path (open import), webpack takes the baked
  // client manifest (closed map). Both are top-level consts in the entry.
  const flightArg =
    transport === "webpack" ? clientManifestExport : "FLIGHT_HOSTED_ROOT";

  const entryPath = join(serverDir, `.vprs-${entryFileName}`);
  const entrySource = `import * as React from "react";
import { createElement } from "react";
import { renderToReadableStream, decodeReply } from ${JSON.stringify(flightServerEntry)};
import { resolvePageAndProps } from ${JSON.stringify(resolveHelper)};
import { matchRoutes } from ${JSON.stringify(matchRouteHelper)};
import { createElementWithReact } from ${JSON.stringify(elementHelper)};
import { handleServerActionRequest } from ${JSON.stringify(actionHelper)};
import { createSealedServerReferenceGate } from ${JSON.stringify(gateHelper)};
import { refuseServerReferences } from ${JSON.stringify(refuseHelper)};
${importLines.join("\n")}

const PAGE_EXPORT = ${JSON.stringify(pageExport)};
const PROPS_EXPORT = ${JSON.stringify(propsExport)};
const LAYOUT_EXPORT = ${JSON.stringify(layoutExport)};
const MODULE_BASE = ${JSON.stringify(moduleBase)};
const MODULE_BASE_PATH = ${JSON.stringify(moduleBasePath)};
const MODULE_BASE_URL = ${JSON.stringify(moduleBaseURL)};
// The esm renderer serializes references as $$id minus this prefix; ids are
// canonically rooted and the browser join strips the base's trailing slash,
// so the prefix must never consume the id's leading slash (same rule as
// resolveFlightRenderer). Baked separately from MODULE_BASE_PATH, which the
// document side still receives verbatim.
const FLIGHT_HOSTED_ROOT = ${JSON.stringify(moduleBasePath.replace(/\/+$/, ""))};
const ROUTE_PATTERNS = ${JSON.stringify(userOptions.routePatterns ?? [])};
const STRIP_HTML_SUFFIX = ${JSON.stringify(userOptions.stripHtmlSuffix ?? true)};
// Built stylesheets, baked from the static manifest, so the document producer
// renders styled HTML on the edge with no per-app CSS wiring. Consumers can
// still override via opts.globalCss.
const BAKED_GLOBAL_CSS = ${JSON.stringify(bakedGlobalCss)};
const HtmlComponent = ${htmlNs}[${JSON.stringify(htmlComp.exportName)}];
const RootComponent = ${rootNs}[${JSON.stringify(rootComp.exportName)}];

/**
 * The content-hashed browser entry to bootstrap hydration with, baked from the
 * client manifest at build time — so no runtime manifest read, and nothing to
 * ship beyond this bundle.
 */
export const ${bootstrapExport} = ${JSON.stringify(bakedBootstrapModules)};

/**
 * Where the built client (ssr) bundle lives, resolved relative to THIS module at
 * runtime. The in-process HTML render imports client references from here, so it
 * must be a location that exists wherever the bundle is deployed — hence
 * import.meta.url, not a build-time absolute path or process.cwd().
 *
 * Guarded: on a runtime whose import.meta.url is not a usable absolute base
 * (workerd rejects it at URL construction), this top-level export would crash
 * the whole module at eval — and it only feeds the runtime-consumer path,
 * which such a runtime never uses (the baked consumer carries its modules
 * compiled in). "/" is the inert fallback.
 */
export const ${clientBaseExport} = (() => {
  try {
    return new URL(${JSON.stringify(relClientFromEdge + "/")}, import.meta.url).href;
  } catch {
    return "/";
  }
})();

/**
 * The webpack-shaped client manifest: hosted client-reference id ->
 * { id, chunks, name }, derived from the client build's Vite manifest at bake
 * time. Chunks list the module's own file plus its transitive import closure
 * (all as hosted paths), so a consumer can preload before the sync require.
 * This is the module map for rendering this build's flight through the
 * webpack transport (react-server-loader/webpack/*) — the closed-registry
 * resolution a fully self-contained deployment needs.
 */
export const ${clientManifestExport} = ${JSON.stringify(bakedClientManifest)};

/**
 * Which RSC transport this bundle renders through ("esm" | "webpack") — baked
 * so the serving handlers self-configure their decode side. A bundle and its
 * handler cannot disagree.
 */
export const flightTransport = ${JSON.stringify(transport)};

/**
 * The build's resolved \`inlineFlight\` mode (false | "blob" | "stream") —
 * baked for the same reason as flightTransport: createEdgeRequestHandler
 * forwards it, so \`build.inlineFlight: "stream"\` streams the document
 * branch without the consumer re-stating the mode at the handler.
 */
export const inlineFlight = ${JSON.stringify(userOptions.build.inlineFlight)};

/**
 * Vite's \`base\` and the flight file name: what a redirect() Location is
 * composed from.
 */
export const routeBase = ${JSON.stringify(viteBase || "/")};
export const rscOutputPath = ${JSON.stringify(userOptions.build.rscOutputPath)};

const routes = {
${routeLines.join("\n")}
};

// Route patterns → baked modules, for rendering unenumerated dynamic urls.
const patternRoutes = {
${patternRouteLines.join("\n")}
};

/** Resolve a route's Page component + live props through the canonical helper. */
async function resolveRoute(url, request, platform) {
  // Exact match for the enumerated/prerendered set; else fall back to matching
  // the url against the route patterns so any concrete dynamic url (e.g. a
  // /profile/<id> that wasn't prerendered) renders per-request on the edge.
  let route = routes[url];
  if (!route && ROUTE_PATTERNS.length) {
    const matched = matchRoutes(ROUTE_PATTERNS, url);
    if (matched) route = patternRoutes[matched.pattern];
  }
  if (!route) throw new Error(${JSON.stringify(UNKNOWN_ROUTE_MARKER + " ")} + url);
  const resolved = await resolvePageAndProps({
    pagePath: route.pagePath,
    propsPath: route.propsPath,
    pageExportName: PAGE_EXPORT,
    propsExportName: PROPS_EXPORT,
    // Nested layouts baked for this route (undefined when unwrapped). The
    // renderer folds resolved.layoutChain around the leaf page.
    layouts: route.layouts,
    layoutExportName: LAYOUT_EXPORT,
    moduleBaseURL: MODULE_BASE_URL,
    routePatterns: ROUTE_PATTERNS,
    stripHtmlSuffix: STRIP_HTML_SUFFIX,
    // The in-flight request, so a loader can read cookies/headers to gate an
    // authenticated route. Present only for per-request edge renders (the
    // handler passes it); undefined at prerender.
    request,
    platform,
    url,
    loader: async (id) => {
      // resolvePage/resolveProps may pass "<path>#<export>"; key by the path.
      const path = String(id).split("#")[0];
      const mod = route.modules[path];
      if (!mod) throw new Error("[edge] no baked module for id: " + id);
      return mod;
    },
  });
  if (resolved.type !== "success") {
    throw resolved.error ?? new Error("[edge] failed to resolve route: " + url);
  }
  return resolved;
}

/** Headless page flight (Page only) — the simple producer. */
export async function ${flightExport}(url, request, platform) {
  const resolved = await resolveRoute(url, request, platform);
  // Page-only compose (Html/Root as Fragment) so nested layouts fold around the
  // leaf; equivalent to createElement(Page, props) when there is no chain.
  return renderToReadableStream(
    createElementWithReact(React, {
      PageComponent: resolved.PageComponent,
      pageProps: resolved.pageProps,
      layoutChain: resolved.layoutChain,
      HtmlComponent: React.Fragment,
      RootComponent: React.Fragment,
    }),
    ${flightArg}
  );
}

/**
 * Full-document flights for the flash-free inline-flight path: two flights from
 * the SAME live props (so markup and inline payload agree). \`full\` is the
 * Html/Root-wrapped document; \`headless\` is the Root-only #root contents the
 * client decodes from the inline payload. Pass live \`cssFiles\`/\`globalCss\`
 * (Map<string, CssContent>) so both carry the page styles.
 */
export async function ${documentExport}(url, opts = {}) {
  const resolved = await resolveRoute(url, opts.request, opts.platform);
  const base = {
    PageComponent: resolved.PageComponent,
    RootComponent,
    pageProps: resolved.pageProps,
    layoutChain: resolved.layoutChain,
    cssFiles: opts.cssFiles ?? new Map(),
    // Default to the built stylesheets (rendered in <head> via the Html
    // component's <Css>) so the edge document is styled out of the box.
    globalCss: opts.globalCss ?? BAKED_GLOBAL_CSS,
    moduleBase: MODULE_BASE,
    moduleBaseURL: MODULE_BASE_URL,
    moduleBasePath: MODULE_BASE_PATH,
    route: url,
    url,
    as: "div",
  };
  const full = renderToReadableStream(
    createElementWithReact(React, { ...base, HtmlComponent }),
    ${flightArg}
  );
  const headless = renderToReadableStream(
    createElementWithReact(React, { ...base, HtmlComponent: React.Fragment }),
    ${flightArg}
  );
  return { full, headless };
}

// Server-action modules baked into this bundle (server React inlined), keyed by
// their server-manifest key. The sealed gate loads from here instead of disk, so
// dispatching an action needs no \`react-server\` condition at runtime.
const ACTION_MODULES = {
${actionDictLines.join("\n")}
};
const ACTION_MANIFEST = {
${actionManifestLines.join("\n")}
};
const actionGate = createSealedServerReferenceGate({
  serverManifest: ACTION_MANIFEST,
  serverRoot: "",
  base: MODULE_BASE_URL,
  loadModule: async (key) => {
    const mod = ACTION_MODULES[key];
    if (!mod) throw new Error("[edge] no baked action module for: " + key);
    return mod;
  },
});

/**
 * Baked server-action handler: a sealed gate over the action modules above,
 * dispatched through the same trust boundary as the on-disk handler (CSRF /
 * body-cap guards, post-import server-reference check) — but with no disk import
 * and no \`react-server\` condition. \`(Request, { projectRoot? }) => Response\`.
 */
export async function ${actionExport}(request, opts = {}) {
  return handleServerActionRequest(request, {
    projectRoot: opts.projectRoot ?? "",
    platform: opts.platform,
    base: MODULE_BASE_URL,
    routeBase,
    rscOutputPath,
    resolveServerReference: (id) => actionGate.resolveServerReference(id),
    // The baked flight pair: arguments decode through THIS bundle's transport
    // (text or multipart FormData, File included) and the { returnValue }
    // response renders through the same renderer the routes use — no JSON
    // re-encoding outside the baked react-server context.
    flightCodec: {
      decodeReply: (body) => decodeReply(body, refuseServerReferences),
      renderResponse: (payload) => renderToReadableStream(payload, ${flightArg}),
    },
    ...opts,
  });
}
`;
  writeFileSync(entryPath, entrySource, "utf8");

  try {
    await viteBuild({
      root: serverDir,
      logLevel: "warn",
      configFile: false,
      resolve: { alias },
      // Pin the edge bundle to the PRODUCTION React build. The vendored
      // react-server-dom-esm transport branches on process.env.NODE_ENV at
      // RUNTIME (the production build drops the flight-timeline debug chunks the
      // dev build emits), and Vite does NOT replace process.env for SSR builds —
      // so without this the edge server emits a DEV flight the production client
      // refuses to decode ("Failed to read a RSC payload created by a development
      // version of React on the server"), and hydrateOrRender silently falls back
      // to static (no hydration, links full-reload). The edge bundle is a
      // production deploy artifact paired with the production client, so bake the
      // mode in rather than depend on the runtime NODE_ENV of the edge process.
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      ssr: { target: "node", noExternal: true },
      build: {
        ssr: true,
        outDir: edgeDir,
        emptyOutDir: true,
        minify: userOptions.build.edge.minify,
        rollupOptions: {
          input: { [entryFileName.replace(/\.js$/, "")]: entryPath },
          output: { preserveModules: false, format: "es" },
        },
      },
    });
    if (userOptions.verbose) {
      logger.info(`${tag} baked single-isolate rsc bundle → ${edgeDir}`);
    }
    // The summary the raw log no longer prints by default: route it through
    // onMetrics so a metricWatcher consumer still sees what got baked where.
    userOptions.onMetrics?.({
      route: "*",
      type: "edge-bake",
      kind: "producer",
      outputPath: edgeDir,
      bakeTime: performance.now() - bakeStart,
      description: "single-isolate rsc bundle",
    });
    // The consumer half (client React + a closed client-module registry), so
    // the pair composes on a runtime with no module loader. No-ops on the esm
    // transport. Emitted only after the producer succeeds — a consumer with
    // nothing to decode is dead weight.
    await buildConsumerBundle({ userOptions, projectRoot, logger });
  } catch (error) {
    // The edge bundle is ADDITIVE and on by default — a bake failure must not
    // fail an otherwise-good build. Warn loudly and skip the artifact; the
    // worker-based dist/server build stands on its own. Opt out with
    // `build.edge: false` if the bake is not wanted.
    const message = error instanceof Error ? error.message : String(error);
    // node:fs/promises and node:path are aliased to the throw-only nodeStub in
    // the bake, so a USER module importing them surfaces as a missing export
    // from the stub — name the real constraint instead of the stub internals.
    const stubHint = message.includes("nodeStub")
      ? " A module in the bake imports node:fs/promises or node:path; the " +
        "baked bundle has no filesystem. Read files at build time instead " +
        "(import.meta.glob, optionally with ?raw) or set build.edge:false."
      : "";
    // Under runner "edge" the pair IS the serving artifact — a build that
    // exits green without it is a broken deploy discovered in production.
    // Warn-and-continue is only sound where the bake is an additive extra.
    if (userOptions.runner === "edge") {
      throw new Error(
        `${tag} edge bundle bake failed and runner 'edge' has no serving ` +
          `artifact without it: ${message}${stubHint}`
      );
    }
    logger.warn(
      `${tag} skipped — edge bundle bake failed (the main build is unaffected; ` +
        `set build.edge:false to silence): ${message}${stubHint}`
    );
  } finally {
    rmSync(entryPath, { force: true });
  }
}
