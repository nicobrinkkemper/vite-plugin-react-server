import { version as viteVersion, type ConfigEnv } from "vite";
import { readFile } from "node:fs/promises";
import { transformTsSource } from "../loader/transformTsSource.js";
import { resolveOptions } from "../config/resolveOptions.js";
import { createDefaultModuleID } from "../config/createModuleID.js";
import { analyzeModule } from "react-server-loader/directives";
import { buildClientPackagesPattern } from "../clientPackages/index.js";
import type { VitePluginFn } from "../types.js";
import { hasLeadingDirective } from "./hasLeadingDirective.js";
import {
  serverReferenceProxyModule,
  serverReferenceSsrStubModule,
} from "./serverReferenceModule.js";

// Virtual id prefix for the client-side server-reference proxy. The real
// `.server` module path is encoded after the prefix.
const PREFIX = "\0vprs-server-ref:";
const SERVER_SUFFIX = /\.server\.[tj]sx?$/;
// How a rewritten dependency module names its proxy: the prefix above without
// the NUL, which a pre-bundled chunk on disk cannot carry through a bundler.
const SPECIFIER = "virtual:vprs-server-ref:";
const NODE_MODULES = /[\\/]node_modules[\\/]/;

/** The export names of a file-level "use server" module, null for any other. */
const serverModuleExports = async (
  source: string,
  path: string
): Promise<string[] | null> => {
  // Strip TS types before analysis — this reads raw source. The transform
  // preserves the top-level "use server" directive and the export names, which
  // is all analyzeModule needs; no parser is injected, so analysis runs on
  // rsl's own version-stable parse.
  const isTsx = /\.[tj]sx$/.test(path);
  const { code } = await transformTsSource(source, path, isTsx ? "tsx" : "ts");
  const analysis = await analyzeModule(code);
  if (
    analysis.type !== "success" ||
    analysis.directiveInfo?.fileLevel?.type !== "server"
  ) {
    return null;
  }
  const names = Array.from(analysis.exports.exports.values()).map(
    (e) => e.exportName
  );
  return names.length > 0 ? names : null;
};

/**
 * What the browser gets for a dependency's "use server" module: its exports,
 * from the proxy module. Null for a module without the directive.
 */
const redirectToProxy = async (
  source: string,
  id: string
): Promise<string | null> => {
  if (!source.includes("use server") || !hasLeadingDirective(source)) {
    return null;
  }
  const path = id.replace(/\?.*$/, "").replace(/\\/g, "/");
  const names = await serverModuleExports(source, path);
  if (!names) return null;
  return `export { ${names.join(", ")} } from ${JSON.stringify(SPECIFIER + path)};\n`;
};

/**
 * The dependency optimizer bundles outside the plugin pipeline, so it needs
 * the redirect as a plugin of its own. The proxy stays external to the
 * pre-bundle: it carries the base and the hosted id, which the optimizer's
 * cache key does not cover.
 */
const OPTIMIZER_PLUGIN_NAME = "vprs-server-reference";
const optimizerOptions = () =>
  parseInt(viteVersion, 10) >= 8
    ? {
        rolldownOptions: {
          plugins: [
            {
              name: OPTIMIZER_PLUGIN_NAME,
              resolveId: {
                filter: { id: /^virtual:vprs-server-ref:/ },
                handler: (source: string) =>
                  source.startsWith(SPECIFIER)
                    ? { id: source, external: true }
                    : null,
              },
              transform: {
                filter: { code: /use server/ },
                handler: (code: string, id: string) => redirectToProxy(code, id),
              },
            },
          ],
        },
      }
    : {
        // Vite 6 and 7 pre-bundle with esbuild.
        esbuildOptions: {
          plugins: [
            {
              name: OPTIMIZER_PLUGIN_NAME,
              setup(build: any) {
                build.onResolve(
                  { filter: /^virtual:vprs-server-ref:/ },
                  (args: { path: string }) => ({ path: args.path, external: true })
                );
                build.onLoad(
                  { filter: /\.[cm]?[jt]sx?$/, namespace: "file" },
                  async (args: { path: string }) => {
                    const contents = await redirectToProxy(
                      await readFile(args.path, "utf8"),
                      args.path
                    );
                    return contents === null ? null : { contents, loader: "js" };
                  }
                );
              },
            },
          ],
        },
      };

/**
 * Client-imported server functions, the dev-correct way.
 *
 * When a `"use client"` component imports a `"use server"` module, the browser
 * needs a `createServerReference` proxy — not the server code. Emitting that
 * proxy AS the `.server` module's transform output fails in dev: a browser-
 * served `.server` module bypasses client import-analysis, so the proxy's
 * transport import (`react-server-dom-esm/client.browser`) reaches the browser
 * as an unresolved bare specifier.
 *
 * Instead, in the client/SSR environments we REDIRECT the import to a virtual
 * client module (`\0vprs-server-ref:<path>`) and emit the proxy there. A virtual
 * module IS import-analyzed like any client module, so its transport import
 * resolves to the dev-optimized URL. The `.server` module itself is only ever
 * loaded in the server environment (its real functions, registerServerReference).
 *
 * The hosted id baked into each `createServerReference(...)` is the module's
 * `moduleID` — identical to what the server registers — so the action POST
 * resolves through the existing endpoint / gate. The SSR environment gets a
 * render-safe stub (the function is an event handler, never called during
 * render; and the browser transport can't init under Node SSG).
 *
 * A dependency's "use server" module has no telling name, so it is recognised
 * by its directive once its source is read, and rewritten to re-export from the
 * same virtual module: by the optimizer plugin when it is pre-bundled, by the
 * transform hook when the browser imports the file itself.
 */
export const serverReferenceClientPlugin: VitePluginFn = (userOptions) => {
  const resolved = resolveOptions(userOptions);
  let moduleID: ((path: string, source: string, isClient: boolean) => string) | undefined =
    resolved.type === "success" ? resolved.userOptions.loader?.moduleID : undefined;
  let normalizer = (resolved.type === "success"
    ? resolved.userOptions.normalizer
    : undefined) as ((p: string) => [unknown, string]) | undefined;
  let viteBase = "/";
  let isServe = false;

  const clientProxy = (realPath: string, src: string, exportNames: string[]) => {
    const normalizedPath = normalizer ? normalizer(realPath)[1] : realPath;
    let hostedId = moduleID ? moduleID(normalizedPath, src, false) : normalizedPath;
    // The server registers a client package's module under a rooted id.
    if (
      !hostedId.startsWith("/") &&
      buildClientPackagesPattern(userOptions.clientPackages ?? [])?.test(realPath)
    ) {
      hostedId = "/" + hostedId;
    }
    return serverReferenceProxyModule(hostedId, exportNames, viteBase);
  };


  return {
    name: "vite-plugin-react-server:server-reference-client",
    enforce: "pre",
    config(_config, env) {
      if (env.command !== "serve") return undefined;
      return {
        environments: { client: { optimizeDeps: optimizerOptions() as Record<string, unknown> } },
      };
    },
    configResolved(config) {
      viteBase = config.base ?? "/";
      isServe = config.command === "serve";
      // Recreate moduleID with the runtime configEnv/mode, mirroring
      // createTransformerPlugin, so the hosted id matches the server side.
      const r = resolveOptions(
        { ...userOptions, loader: { ...userOptions.loader, mode: config.mode } },
        true
      );
      if (r.type === "success") {
        normalizer = r.userOptions.normalizer as typeof normalizer;
        if (r.userOptions.loader) {
          const env: ConfigEnv = {
            command: config.command,
            mode: config.mode,
            isSsrBuild: Boolean(config.build.ssr),
            isPreview: false,
          };
          r.userOptions.loader.moduleID = createDefaultModuleID(
            r.userOptions,
            env,
            config.mode as "development" | "production" | "test"
          );
          moduleID = r.userOptions.loader.moduleID;
        }
      }
    },

    resolveId: {
      // The handler acts on ids it produced (PREFIX, SPECIFIER) and on
      // `.server.*` specifiers once the query is dropped; the filter says the
      // same so the bundler can skip every other import without calling into JS.
      filter: { id: [/^(?:\0|virtual:)vprs-server-ref:/, /^[^?]*\.server\.[tj]sx?(?:\?|$)/] },
      async handler(source, importer) {
        const env = this.environment?.name;
        if (env !== "client" && env !== "ssr") return null;
        if (source.startsWith(PREFIX)) return source; // already ours
        if (source.startsWith(SPECIFIER)) {
          return PREFIX + source.slice(SPECIFIER.length);
        }
        const clean = source.split("?")[0];
        if (!SERVER_SUFFIX.test(clean)) return null;
        const real = await this.resolve(source, importer, { skipSelf: true });
        if (!real || real.external) return null;
        return PREFIX + real.id;
      },
    },

    load: {
      filter: { id: /^\0vprs-server-ref:/ },
      async handler(id) {
        if (!id.startsWith(PREFIX)) return null;
        const realPath = id.slice(PREFIX.length).split("?")[0];
        const src = await readFile(realPath, "utf8");

        const exportNames = await serverModuleExports(src, realPath);
        // Not actually a "use server" module — hand back the real source.
        if (!exportNames) return src;

        return this.environment?.name === "client"
          ? clientProxy(realPath, src, exportNames)
          : serverReferenceSsrStubModule(exportNames);
      },
    },

    // Runs ahead of Vite's import analysis, which resolves the re-export. The
    // transformer's own hook runs after it, too late to add an import.
    transform: {
      filter: { id: /\.[cm]?[jt]sx?(?:\?|$)/, code: /use server/ },
      async handler(code, id) {
        if (!isServe || this.environment?.name !== "client") return null;
        if (!NODE_MODULES.test(id)) {
          // Keep the original module in Vite's graph so edits invalidate its proxy.
          if (id.startsWith("\0") || id.includes("?") || !/\.[cm]?[jt]sx?$/.test(id)) return null;
          if (!code.includes("use server") || !hasLeadingDirective(code)) return null;
          const names = await serverModuleExports(code, id);
          return names ? { code: clientProxy(id, code, names), map: null } : null;
        }
        const redirect = await redirectToProxy(code, id);
        return redirect === null ? null : { code: redirect, map: null };
      },
    },
  };
};
