import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, rm, writeFile, readFile, symlink } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { resolve, join, dirname } from "node:path";
import { chromium, type Browser } from "playwright";
import {
  getCondition,
  REACT_CONDITION,
} from "../../plugin/config/getCondition.js";

// React derives a useId from the forks (siblings) above the component. The
// server renders a page inside the whole document, the client hydrates only
// #root, so both must count the same forks or every id differs. React leaves a
// mismatched id attribute as the server wrote it and a production build says
// nothing, so comparing the DOM before and after hydration would pass either
// way: each component also reports the id its hydrated instance holds.
const browserAvailable = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();
if (!browserAvailable && process.env["VPRS_REQUIRE_BROWSER"]) {
  throw new Error(
    "VPRS_REQUIRE_BROWSER is set but Playwright Chromium is not installed"
  );
}

const fixturesDir = resolve(__dirname, "../fixtures/use-id-hydration.test");
const NAMES = ["direct", "inner", "nested"];

const SOURCES: Record<string, string> = {
  "src/Ids.client.tsx": `"use client";
import * as React from "react";
export function Id({ name }) {
  const id = React.useId();
  const [live, setLive] = React.useState(null);
  React.useEffect(() => setLive(id), [id]);
  return <i data-name={name} id={id} data-live={live} />;
}
export function Ids() {
  return <div><b>{"sibling"}</b><Id name="inner" /></div>;
}
`,
  "src/Page.tsx": `import * as React from "react";
import { Id, Ids } from "./Ids.client.js";
export const Page = () => (
  <main>
    <Id name="direct" />
    <Ids />
    <section><p>{"sibling"}</p><Id name="nested" /></section>
  </main>
);
`,
  "src/routes/page.tsx": `export { Page } from "../Page.js";\n`,
  // A route head renders its tags in the document only, never in the flight
  // the client hydrates from; the layout adds a fork of its own.
  "src/routes/titled/page.tsx": `export { Page } from "../../Page.js";\n`,
  "src/routes/titled/head.ts": `export const head = {
  title: "titled",
  meta: [{ name: "description", content: "d" }],
};
`,
  "src/routes/titled/route.tsx": `import * as React from "react";
export const Layout = ({ children }) => <div><nav>{"nav"}</nav>{children}</div>;
`,
  "src/Html.tsx": `import * as React from "react";
export const Html = ({ Root, Page, pageProps, cssFiles }) => {
  const head = <head><meta charSet="utf-8" /><title>{"custom"}</title></head>;
  const body = (
    <body data-custom-html="">
      <Root as="div" id="root" cssFiles={cssFiles} Page={Page} pageProps={pageProps} />
    </body>
  );
  return <html>{head}{body}</html>;
};
`,
  "src/client.tsx": `"use client";
import * as React from "react";
import { startClient } from "vite-plugin-react-server/router/client";
const Theme = React.createContext("");
startClient({
  moduleBaseURL: "/",
  wrap: window.__wrap
    ? (tree) => <Theme.Provider value="dark">{tree}</Theme.Provider>
    : undefined,
});
`,
  // The head/body pair, and a second element in <body>.
  "src/FooterHtml.tsx": `import * as React from "react";
export const Html = ({ Root, Page, pageProps, cssFiles }) => (
  <html>
    <head><title>{"footer"}</title></head>
    <body data-custom-html="">
      <Root as="div" id="root" cssFiles={cssFiles} Page={Page} pageProps={pageProps} />
      <footer>{"footer"}</footer>
    </body>
  </html>
);
`,
  // A shell of another shape: no <head>, and a second element in <body>.
  "src/BareHtml.tsx": `import * as React from "react";
export const Html = ({ Root, Page, pageProps, cssFiles }) => (
  <html>
    <body data-custom-html="">
      <Root as="div" id="root" cssFiles={cssFiles} Page={Page} pageProps={pageProps} />
      <footer>{"footer"}</footer>
    </body>
  </html>
);
`,
  "index.html":
    `<!DOCTYPE html><html><head></head><body><div id="root"></div>` +
    `<script type="module" src="/src/client.tsx"></script></body></html>`,
  "build.mjs": `import { createBuilder } from "vite";
import { vitePluginReactServer } from "vite-plugin-react-server";
const { RUNNER, TRANSPORT, HTML } = process.env;
const Html = {
  custom: "src/Html.tsx",
  footer: "src/FooterHtml.tsx",
  bare: "src/BareHtml.tsx",
}[HTML];
const builder = await createBuilder({
  configFile: false,
  root: process.cwd(),
  mode: "production",
  esbuild: { jsx: "automatic" },
  plugins: vitePluginReactServer({
    runner: RUNNER,
    transport: TRANSPORT,
    ...(Html ? { Html } : {}),
    moduleBase: "src",
    routes: { dir: "routes" },
    build: { outDir: "dist", edge: true },
    moduleBasePath: "",
    moduleBaseURL: "/",
    projectRoot: process.cwd(),
  }),
});
await builder.buildApp();
console.log("BUILD_OK");
process.exit(0);
`,
  // Two hosts over one build: the prerendered files, and the edge handler
  // rendering every document per request.
  "serve.mjs": `import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { createEdgeRequestHandler } from "vite-plugin-react-server/edge";
import { toNodeListener } from "vite-plugin-react-server/request-handler";
import * as bundle from "./dist/server-edge/render.js";
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };
const roots = ["dist/static", "dist/client"].map((d) => join(process.cwd(), d));
const file = (res, pathname) => {
  const hit = roots.map((r) => join(r, pathname)).find((f) => existsSync(f));
  if (!hit) return false;
  res.writeHead(200, { "content-type": MIME[extname(hit)] ?? "application/octet-stream" });
  res.end(readFileSync(hit));
  return true;
};
const pathOf = (req) =>
  new URL(req.url.replace(/^\\/+/, "/"), "http://localhost").pathname;
const notFound = (res) => { res.writeHead(404); res.end(); };
const edge = toNodeListener(createEdgeRequestHandler(bundle));
const listen = (handler) => new Promise((done) => {
  const server = createServer(handler).listen(0, () => done(server.address().port));
});
const prerendered = await listen((req, res) => {
  const p = pathOf(req);
  if (!file(res, extname(p) ? p : join(p, "index.html"))) notFound(res);
});
const perRequest = await listen((req, res) => {
  const p = pathOf(req);
  if (extname(p) && p !== "/index.html" && file(res, p)) return;
  return edge(req, res);
});
console.log("PORTS " + JSON.stringify({ prerendered, perRequest }));
`,
};

/** What src/client.tsx holds; SOURCES has the startClient one. */
const ENTRIES: Record<string, string> = {
  startClient: SOURCES["src/client.tsx"]!,
  // The example's own entry, so the test covers what the example ships.
  hydrateOrRender: readFileSync(
    resolve(__dirname, "../../examples/react-router/src/client.tsx"),
    "utf8"
  ),
  // Only the sibling FooterHtml has in <body>; the head/body pair is repeated.
  bodySiblings: `"use client";
import * as React from "react";
import { createReactFetcher, hydrateOrRender } from "vite-plugin-react-server/utils";
hydrateOrRender(
  document.getElementById("root"),
  async () => <>{await createReactFetcher()}{null}</>
);
`,
  // The siblings BareHtml has around #root, and none for the missing <head>.
  ownFork: `"use client";
import * as React from "react";
import { createReactFetcher, hydrateOrRender } from "vite-plugin-react-server/utils";
hydrateOrRender(
  document.getElementById("root"),
  async () => <>{await createReactFetcher()}{null}</>,
  { headBodyFork: false }
);
`,
};

type Ports = { prerendered: number; perRequest: number };

/** Run a fixture script until its output matches; reject if it ends first. */
function runUntil(
  cwd: string,
  script: string,
  env: Record<string, string>,
  marker: RegExp
): Promise<{ child: ChildProcess; match: RegExpMatchArray }> {
  return new Promise((done, fail) => {
    const child = spawn("node", [script], {
      cwd,
      env: { ...process.env, NODE_ENV: "production", ...env },
    });
    let output = "";
    let stdout = "";
    child.stderr.on("data", (d) => (output += d));
    child.stdout.on("data", (d) => {
      output += d;
      stdout += d;
      const match = stdout.match(marker);
      if (match) done({ child, match });
    });
    child.on("error", fail);
    child.on("exit", (code) =>
      fail(new Error(`${script} ended (${code}):\n${output}`))
    );
  });
}

const idsInHtml = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<i [^>]*data-name[^>]*>/g)].map(([tag]) => [
      tag.match(/data-name="([^"]*)"/)?.[1],
      tag.match(/ id="([^"]*)"/)?.[1],
    ])
  );

describe.skipIf(!browserAvailable).each(["esm", "webpack"])(
  "useId — transport %s",
  (transport) => {
    describe.each([
      { html: "default", entry: "startClient" },
      { html: "custom", entry: "startClient" },
      { html: "default", entry: "hydrateOrRender" },
      { html: "custom", entry: "hydrateOrRender" },
      { html: "footer", entry: "bodySiblings" },
      { html: "bare", entry: "ownFork" },
    ])("$html Html, $entry", ({ html, entry }) => {
      const dir = join(fixturesDir, `${transport}-${html}-${entry}`);
      let host: ChildProcess | undefined;
      let browser: Browser | undefined;
      let ports: Ports;

      beforeAll(async () => {
        await rm(dir, { recursive: true, force: true });
        for (const [path, source] of Object.entries(SOURCES)) {
          await mkdir(dirname(join(dir, path)), { recursive: true });
          await writeFile(
            join(dir, path),
            path === "src/client.tsx" ? ENTRIES[entry]! : source
          );
        }
        await symlink(
          resolve(__dirname, "../../node_modules"),
          join(dir, "node_modules"),
          "dir"
        );
        const mainLeg = getCondition() === REACT_CONDITION.server;
        await runUntil(
          dir,
          "build.mjs",
          {
            NODE_OPTIONS: mainLeg ? "--conditions react-server" : "",
            RUNNER: mainLeg ? "main" : "isolated",
            TRANSPORT: transport,
            HTML: html,
          },
          /BUILD_OK/
        );
        // The baked pair carries both halves; its host runs without a condition.
        const served = await runUntil(
          dir,
          "serve.mjs",
          { NODE_OPTIONS: "" },
          /PORTS (\{.*\})/
        );
        host = served.child;
        ports = JSON.parse(served.match[1]!);
        browser = await chromium.launch();
      }, 180000);

      afterAll(async () => {
        await browser?.close();
        host?.kill();
        if (!process.env["KEEP_FIXTURE"])
          await rm(dir, { recursive: true, force: true });
      });

      describe.each(["prerendered", "perRequest"] as const)("%s", (delivery) => {
        // Only startClient has a wrap option.
        it.each([
          { route: "/", wrap: false },
          { route: "/", wrap: true },
          { route: "/titled/", wrap: false },
          { route: "/titled/", wrap: true },
        ].filter(({ wrap }) => !wrap || entry === "startClient"))("$route hydrates with the server's ids (wrap: $wrap)", async ({ route, wrap }) => {
          const url = `http://localhost:${ports[delivery]}${route}`;
          const source =
            delivery === "prerendered"
              ? await readFile(join(dir, "dist/static", route, "index.html"), "utf8")
              : await (
                  await fetch(url, { headers: { accept: "text/html" } })
                ).text();
          expect(source.includes("data-custom-html")).toBe(html !== "default");
          const titled = route === "/titled/";
          expect(source.includes('<meta name="description"')).toBe(titled);
          expect(source.includes("<nav>")).toBe(titled);
          const serverIds = idsInHtml(source);
          expect(Object.keys(serverIds).sort()).toEqual(NAMES);
          expect(new Set(Object.values(serverIds)).size).toBe(NAMES.length);

          const page = await browser!.newPage();
          try {
            const complaints: string[] = [];
            page.on("pageerror", (e) => complaints.push(String(e)));
            page.on("console", (m) => {
              if (m.type() === "error" || m.type() === "warning")
                complaints.push(`${m.text()} (${m.location().url})`);
            });
            // A favicon request the fixture has no file for is not hydration's.
            await page.route("**/favicon.ico", (r) => r.fulfill({ status: 204 }));
            await page.addInitScript((on) => {
              (window as unknown as { __wrap: boolean }).__wrap = on;
            }, wrap);
            await page.goto(url);
            await page.waitForFunction(
              (count) =>
                document.querySelectorAll("[data-live]").length === count,
              NAMES.length,
              { timeout: 15000 }
            );
            const hydrated = await page.evaluate(() =>
              [...document.querySelectorAll<HTMLElement>("[data-name]")].map(
                (el) => [el.dataset["name"]!, el.id, el.dataset["live"]!] as const
              )
            );
            const attributes = Object.fromEntries(hydrated.map(([n, id]) => [n, id]));
            const live = Object.fromEntries(hydrated.map(([n, , id]) => [n, id]));
            expect({ attributes, live }).toEqual({
              attributes: serverIds,
              live: serverIds,
            });
            expect(complaints).toEqual([]);
          } finally {
            await page.close();
          }
        });
      });
    });
  }
);
