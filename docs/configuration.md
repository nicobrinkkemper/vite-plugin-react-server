# Configuration

```ts
import { defineConfig } from "vite";
import { vitePluginReactServer } from "vite-plugin-react-server";

export default defineConfig({
  plugins: vitePluginReactServer({
    // Required
    runner: "isolated",                // "main" | "isolated" | "edge" — the
                                       // execution paradigm; see below
    moduleBase: "src",
    Page: "src/page.tsx",              // string or (url: string) => string
                                       // (build.pages, below, lists the urls)

    // Optional — "esm" (default) or "webpack"; see "Transport" below
    transport: process.env.NODE_ENV === "production" ? "webpack" : "esm",

    // Optional — file-based routing (replaces Page/props/build.pages, see below)
    // routes: { dir: "routes" },      // scans src/routes/** — see docs/routing.md

    // Optional — component resolution
    props: "src/props.ts",             // string or (url: string) => string
    Html: "src/Html.tsx",              // string — HTML shell component
    Root: "src/Root.tsx",              // string — root wrapper component
    pageExportName: "Page",            // named export to use from Page file
    propsExportName: "props",          // named export to use from props file
    // clientEntry: "src/client.tsx",  // rarely needed — see "Client entry" below

    // Optional — direct component references (react-server condition only)
    // components: { Page: MyPage, Html: MyHtml, Root: MyRoot },

    // Optional — URL handling
    moduleBasePath: "",                // second arg to renderToPipeableStream
    moduleBaseURL: "/",                // URL prefix for modules (default: VITE_BASE_URL || "/")
    publicOrigin: "",                  // static replacement for location.origin

    // Optional — CSS
    css: {
      inlineCss: true,                 // inline small CSS files (default: true)
      inlineThreshold: 4096,           // size threshold in bytes
      inlinePatterns: [],              // RegExp[] — always inline these
      linkPatterns: [],                // RegExp[] — always link these
    },

    // Optional — build
    build: {
      pages: ["/"],
      dir: "dist",
      client: "client",
      server: "server",
      static: "static",
      hash: "hash",
      preserveModulesRoot: false,      // keep src/ in output paths
      renderMode: "parallel",          // "parallel" | "sequential"
      batchSize: 8,                    // pages per batch in parallel mode
      rscOutputPath: "index.rsc",
      htmlOutputPath: "index.html",
      // How the flight payload rides inside the HTML: "blob" (alias true)
      // buffers it into each prerendered index.html — static/CDN targets;
      // "stream" interleaves it into per-request document renders as they
      // stream — dynamic/edge targets; false fetches .rsc instead.
      // "stream" is a per-request shape: transport "webpack" freezes its
      // prerendered snapshots with the blob form instead, and the esm SSG
      // pass leaves prerendered pages un-inlined (they fetch .rsc).
      // Build-time, per-target choice. See docs/build-output.md.
      inlineFlight: false,

      // Optional — single-isolate edge bundle (additive; ON by default).
      // `boolean | { outDir?, minify?, transport? }`. See docs/edge.md.
      //   edge: false             — opt out
      //   edge: { minify: false } — keep on, tune a default
      //   transport: follows the top-level `transport`; set that one instead
      edge: true,
    },

    // Optional — workers
    // htmlWorkerPath: "./custom-html-worker.js",
    // rscWorkerPath: "./custom-rsc-worker.js",
    rscTimeout: 5000,
    htmlTimeout: 15000,
    htmlWorkerStartupTimeout: 5000,
    rscWorkerStartupTimeout: 5000,

    // Optional — dev
    dev: {
      useRscWorker: false,             // use worker in dev mode (default: false)
    },

    // Optional — observability
    verbose: true,
    onMetrics: (metrics) => console.log(metrics),
    onEvent: (event) => console.log(event),
  }),
});
```

## File-based routing (`routes`)

`routes` turns on the file-based router (v3+): the file tree under the routes
directory becomes the URL tree, and vprs derives `Page`, `props`,
`routePatterns` and the prerender worklist from it — you don't restate them.

```ts
routes: {
  dir: "routes",                       // relative to moduleBase; omit to scan moduleBase itself
  staticPaths: {                       // vprs's getStaticPaths, per dynamic route
    "/greet/$name": () => [{ name: "ada" }, { name: "grace" }],
  },
},
```

It also accepts an already-built router table — a `fileRouter()` result or a
hand-rolled equivalent. Explicit `Page` / `props` / `routePatterns` /
`build.pages` still win over what the router derives. Full guide:
[Routing](./routing.md).

## Component Resolution

The plugin resolves components in this order:

1. **`components.*`** — direct references (highest priority, react-server only)
2. **Path strings/functions** — `Page`, `Html`, `Root`, `props`
3. **Plugin defaults** — fallback

### Path-based (recommended)

Works in both dev modes. Supports HMR and per-route components.

```ts
Page: (url) => `src/pages${url}page.tsx`,
props: (url) => `src/pages${url}props.ts`,
Html: "src/Html.tsx",
```

### Direct references

Faster builds, no file resolution. Only works when the main thread has the `react-server` condition.

```ts
import { MyHtml } from "./src/Html.js";

components: { Html: MyHtml },
```

## Client entry

For the conventional setup — an `index.html` with `<script type="module" src="/src/client.tsx">` (or similar) — you do **not** need to set `clientEntry`. vprs leaves that file to Vite's own entry-point discovery and won't add it as a duplicate input, even if the file carries a `"use client"` directive.

Set `clientEntry` only when the client entry isn't referenced from `index.html` and needs to be picked up another way. Naming an entry `index.html` already loads is a mistake: an `"esm"` build then warns that per-request documents will not hydrate. With `transport: "webpack"`, load the entry from `index.html` instead: naming a `"use client"` entry here fails that build.

## Runner

`runner` declares the execution paradigm — where react-server executes — and
is required. The declared runner is validated against the process condition at
config-resolve time, so a mismatch is a loud error rather than a silently
different topology.

| Runner | Scripts carry | RSC runs on | Trade |
|--------|---------------|-------------|-------|
| `"isolated"` | no flag | Worker thread | No launch flags, better isolation |
| `"main"` | `NODE_OPTIONS='--conditions react-server'` | Main thread | A bit faster, better stack traces, React usable in `vite.config.ts` |
| `"edge"` | no flag | Single isolate (baked pair) | Portability; requires `transport: "webpack"`, the pair is the serving artifact (`build.edge: false` errors, a failed bake fails the build), and dev runs the isolated worker shape — the pair serves prod |

`"main"` and `"isolated"` produce identical output. Under `"main"`, the RSC
worker is skipped in dev — Vite's environment runner handles HMR directly.

## Build Scripts

The scripts match the declared runner. With `runner: "isolated"`:

```json
{
  "scripts": {
    "dev": "vite",
    "build": "vite build --app",
    "preview": "vite preview"
  }
}
```

With `runner: "main"`, every command states the flag that topology requires
(`vite.config.ts` and its imports resolve before plugin code runs, so the
flag cannot be added retroactively):

```json
{
  "scripts": {
    "dev": "NODE_OPTIONS='--conditions react-server' vite",
    "build": "NODE_OPTIONS='--conditions react-server' vite build --app",
    "preview": "NODE_OPTIONS='--conditions react-server' vite preview"
  }
}
```

## Third-party `"use client"` packages

Libraries like Chakra UI, MUI, Mantine, react-aria, and framer-motion ship per-file `"use client"` directives in their compiled output. vprs picks them up automatically: the server build converts each directive module into a client reference instead of executing it under the `react-server` condition, so server components can import the package's components directly. The client build gives each such module a file of its own, whether or not a first-party client module imports it too, and the reference names that file. See the README's "Third-party client-component packages" section for the usage rules.

Detection runs once at config-time via [`vitefu.crawlFrameworkPkgs`](https://github.com/bluwy/vitefu): any package with `react` in `peerDependencies` is added to the bundle's `noExternal` list and has its directives preserved through esbuild's pre-bundle (`optimizeDeps.exclude`); `"use client"` modules that server code imports are emitted as their own client chunks, for the browser and for the html-worker at SSG render time. The client build finds them by name: each name a server module imports from a package is followed through the package's re-exports to the module that holds it. A namespace import (`import * as ui from "pkg"`) names nothing to follow, so a component reached that way is not hosted and the [client reference check](#client-reference-check) fails the build; import the names instead.

| Option | Type | Default | Purpose |
|--------|------|---------|---------|
| `clientPackages` | `readonly string[]` | `[]` | Manual additions, merged with auto-detected. Use for packages that don't list `react` in peerDeps but should be treated as client-packages anyway. |
| `excludeClientPackages` | `readonly string[]` | `[]` | Skip auto-detected packages. Common case: dev-only Storybook deps that aren't part of the prod import graph. |

```ts
vitePluginReactServer({
  runner: "isolated",
  // ... other options ...
  clientPackages: ["@my-org/internal-ui"],
  excludeClientPackages: [
    "@storybook/react",
    "@storybook/react-vite",
    "@storybook/react-dom-shim",
  ],
});
```

If detection fails (missing lockfile, monorepo edge), the build continues with whatever's in `clientPackages` — and emits a warning if `verbose: true`.

## Client reference check

The server build bakes each client reference's id into the flight payload, and the browser imports `moduleBaseURL + id`. Once every environment is built, the build checks every client module that a server entry imports, directly or through other modules, and that the server bundle kept: its id must name a file the client build wrote. The build fails when one does not:

```
[vite-plugin-react-server] A client reference has no file in the browser build, so the browser could not load it:
  - src/components/Link.client.tsx is referenced as /assets/components/Link.client.js, but dist/static/assets/components/Link.client.js does not exist: dist/static/.vite/manifest.json has no entry for it.
```

An id that is an absolute URL (`https://…`, `//…`) is never checked: that is how a reference served from somewhere else on purpose is written.

## `preserveModulesRoot`

Controls whether `moduleBase` (e.g. `src/`) appears in output paths:

| Value | Input | Output |
|-------|-------|--------|
| `false` (default) | `src/page/home.tsx` | `dist/client/page/home.js` |
| `true` | `src/page/home.tsx` | `dist/client/src/page/home.js` |

## App Mode (`--app`)

`vite build --app` is the whole story — the plugin supplies its own
`builder.buildApp`, which builds every environment in order and then runs the
post-build steps (deferred static generation, the edge bake, the
transport-webpack freeze). Do **not** define a `builder.buildApp` of your own:
a config-level hook overrides the plugin's and silently skips those post-build
steps.

```ts
export default defineConfig({
  plugins: [vitePluginReactServer(options)],
});
```

## Transport

The deploy's RSC flight flavor. One rule picks it:

- **`"esm"`** (the default) for static sites and for development.
- **`"webpack"`** for production when the app has server actions or renders per
  request, on a Node host as much as on an edge runtime.

Action ids are checked against a sealed list under both transports, and server
references in action arguments are refused (see
[Server Actions → Security](./server-actions.md#security)). `"webpack"`
additionally limits client modules to a list the build wrote: rendering a
reference that is not on it is an error. With `"esm"` a client reference is a
path under `moduleBaseURL`, taken from what the build registered rather than
from the request, and imported without a second check.

The option is a plain value, so setting it per mode is ordinary JavaScript,
and this is the config that follows the rule:

```ts
vitePluginReactServer({
  runner: "isolated", // or "main"
  moduleBase: "src",
  routes: { dir: "routes" },
  transport: process.env.NODE_ENV === "production" ? "webpack" : "esm",
});
```

Dev and production are separate sessions, each internally coherent, so a
flavor per mode is safe in a way that mixing flavors within one deploy is not.
In dev there is no built list for `"webpack"` to check against, so it closes
nothing off there. `runner: "edge"` refuses `"esm"` in every mode, dev
included; set the plain `transport: "webpack"` with it.

### Serving a webpack build

`"webpack"` needs the edge bake (`build.edge`, on by default; `false` is a
config error) and is served through the pair it writes: `render.js` renders the
flight, `consumer.js` turns it into HTML with the listed client modules
compiled in. On a Node server:

```ts
// server.ts
import { createServer } from "node:http";
import { createRequestHandler, toNodeListener } from "vite-plugin-react-server/request-handler";
import { createEdgeRenderHook } from "vite-plugin-react-server/edge";
import * as bundle from "./dist/server-edge/render.js";
import { renderFlightToHtml } from "./dist/server-edge/consumer.js";

const app = createRequestHandler({
  staticDir: "dist/static",
  render: createEdgeRenderHook(bundle, { renderFlightToHtml }),
  action: bundle.handleRouteAction,
});

createServer(toNodeListener(app)).listen(3000);
```

Start it with `NODE_ENV=production` and without `--conditions`. Leaving out
`renderFlightToHtml` also works on Node: vprs's own renderer then imports
client modules from `dist/client` at request time instead of using the
compiled-in ones. For other hosts see [Edge / Single-Isolate](./edge.md).

### What it means for stack traces

In development nothing: server, client and action errors name the source
module under both transports. In production, server component and action
errors point into the baked `render.js` under both, and browser errors into the
same hashed chunks. The one difference is a client component that throws while
the server renders it to HTML: `consumer.js` is one minified file, where the
renderer that imports from `dist/client` names the module's own file.

### One flavor per deploy

With `"webpack"` the whole deploy carries one flavor, and every artifact
renders once, in that flavor: the option defaults the edge bake to the
webpack pair, and the enumerated routes' `index.html`/`index.rsc` snapshots
render **through that pair** — the same producer + consumer a deployed
handler runs — instead of through the esm SSG pass. One deploy may then
serve any route from the CDN or the per-request handler interchangeably; the
browser client, the inline flight, and the fetched `.rsc` payloads all
agree. Build events and metrics are unchanged: the pair render owns the same
`build.ssg.*`/`file.write` events and `ssg-render` summary the esm pass
emits.

The dev server follows the option too: with `"webpack"` it renders
webpack-flavored flight and the browser decodes it live.

Do not hand-mix flavors instead: an esm-hydrated document cannot decode a
webpack `.rsc` (and vice versa), so serving both to one client breaks
navigation between them. Per-surface splits are fine only when a single
surface actually serves a given deploy — which is exactly what this option
exists to make unnecessary.

The [vprs-starter](https://github.com/nicobrinkkemper/vprs-starter) is the
living example: `runner: "edge"` with `transport: "webpack"`, and its Vercel
deploy serves `/about` from CDN snapshots while `/` renders per request — with
client-side navigation across that boundary, which is precisely what one flavor buys.

## Metric Watcher

Opt-in build output: wire `metricWatcher` into `onMetrics` and the build prints
per-route lines, batch overviews and cold-start attribution instead of the raw
summaries. See [API Reference → Metric Watcher](./api-reference.md#metric-watcher)
for the output format and options.

```ts
import { metricWatcher } from "vite-plugin-react-server/metrics";

vitePluginReactServer({
  runner: "isolated",
  onMetrics: metricWatcher(),
});
```
