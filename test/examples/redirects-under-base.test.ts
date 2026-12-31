import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, rm, writeFile, symlink, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, type Server } from "node:http";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import {
  createRequestHandler,
  toNodeListener,
} from "vite-plugin-react-server/request-handler";
import {
  getCondition,
  REACT_CONDITION,
} from "../../plugin/config/getCondition.js";
import { spawnViteDev, stopViteDev, waitForServer } from "../e2e/devServer.js";

// Every way the browser leaves for another route on its own, under a base:
// an action redirect() with and without the router, a loader redirect(), and
// the document load a failed navigation falls back to. Each must end on the
// route with "/app/" in the address once, also when the route itself starts
// with "app". The same checks run against each server that answers a redirect;
// the flight file has a custom name, so nothing may assume "index.rsc".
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

const mainLeg = getCondition() === REACT_CONDITION.server;
const BASE = "/app/";
const FLIGHT = "payload.rsc";
const leg = mainLeg ? "server" : "client";
const DEV_PORT = mainLeg ? 4231 : 4232;
const HOST_PORT = mainLeg ? 4233 : 4234;
const devDir = resolve(
  __dirname,
  `../fixtures/redirects-under-base-dev-${leg}.test`
);
const buildDir = resolve(
  __dirname,
  `../fixtures/redirects-under-base-${leg}.test`
);

async function setupFixture(dir: string) {
  await rm(dir, { recursive: true, force: true });
  const write = async (file: string, source: string) => {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), source);
  };
  await write(
    "src/actions.server.ts",
    `"use server";\n` +
      `import { redirect } from "vite-plugin-react-server/router";\n` +
      `export async function go(to: string) {\n` +
      `  redirect(to);\n` +
      `}\n`
  );
  // `routed` is called through the router's flight client, which has hooks for
  // a redirect; `direct` is the module's own proxy, which has none.
  await write(
    "src/Controls.client.tsx",
    `"use client";\n` +
      `import * as React from "react";\n` +
      `import { Link } from "vite-plugin-react-server/router/client";\n` +
      `import { go as direct } from "./actions.server.js";\n` +
      `export function Controls({ routed }: { routed: (to: string) => Promise<void> }) {\n` +
      `  const [ready, setReady] = React.useState(false);\n` +
      `  React.useEffect(() => {\n` +
      `    Object.assign(window, { routed, direct });\n` +
      `    setReady(true);\n` +
      `  }, [routed]);\n` +
      `  return (\n` +
      `    <nav data-ready={ready ? "yes" : "no"}>\n` +
      `      <Link id="to-target" to="/target/?q=1">target</Link>\n` +
      `      <Link id="to-old" to="/old/target">old</Link>\n` +
      `      <Link id="to-old-own" to="/old/own">old own</Link>\n` +
      `    </nav>\n` +
      `  );\n` +
      `}\n`
  );
  const page = (heading: string, controls: string, actions: string) =>
    `import * as React from "react";\n` +
    `import { Controls } from "${controls}";\n` +
    `import { go } from "${actions}";\n` +
    `export const Page = () => (\n` +
    `  <main>\n` +
    `    <h1 id="heading">${heading}</h1>\n` +
    `    <Controls routed={go} />\n` +
    `  </main>\n` +
    `);\n`;
  await write(
    "src/routes/page.tsx",
    page("home", "../Controls.client.js", "../actions.server.js")
  );
  await write(
    "src/routes/target/page.tsx",
    page("target", "../../Controls.client.js", "../../actions.server.js")
  );
  await write(
    "src/routes/app/x/page.tsx",
    page("app-x", "../../../Controls.client.js", "../../../actions.server.js")
  );
  await write(
    "src/routes/old/$to/page.tsx",
    `import * as React from "react";\n` +
      `export const Page = () => <h1 id="heading">old</h1>;\n`
  );
  await write(
    "src/routes/old/$to/props.ts",
    `import { redirect } from "vite-plugin-react-server/router";\n` +
      `export const props = (url: string) =>\n` +
      `  redirect(url.includes("old/own") ? "/app/x" : "/target?from=loader");\n`
  );
  await write(
    "src/client.tsx",
    `"use client";\n` +
      `import { startClient } from "vite-plugin-react-server/router/client";\n` +
      `startClient({ moduleBaseURL: import.meta.env.BASE_URL });\n`
  );
  await write(
    "index.html",
    `<!DOCTYPE html><html><head></head><body><div id="root"></div>` +
      `<script type="module" src="/src/client.tsx"></script></body></html>`
  );
  await symlink(
    resolve(__dirname, "../../node_modules"),
    join(dir, "node_modules"),
    "dir"
  );
}

function describeRedirects(origin: string, browser: () => Browser) {
  /** A hydrated home page; `documents` holds the document loads after it. */
  const openHome = async () => {
    const page = await browser().newPage();
    const documents: string[] = [];
    page.on("request", (r) => {
      if (r.resourceType() === "document") documents.push(r.url());
    });
    await page.goto(`${origin}${BASE}`);
    await page.waitForSelector('[data-ready="yes"]', { timeout: 30000 });
    documents.length = 0;
    return { page, documents };
  };
  const callAction = (page: Page, via: "routed" | "direct", to: string) =>
    page.evaluate(
      ([name, target]) => {
        const actions = window as unknown as Record<
          string,
          (to: string) => Promise<void>
        >;
        void actions[name!]!(target!);
      },
      [via, to]
    );
  // createHost adds the trailing slash to a document address; no other
  // difference is let through.
  const unslashed = (href: string) => href.replace(/\/(?=\?|$)/, "");
  const landsOn = async (page: Page, address: string, heading: string) => {
    const at = async () => ({
      address: unslashed(page.url()),
      heading: await page.evaluate(
        () => document.querySelector("#heading")?.textContent
      ),
    });
    await expect
      .poll(() => at().catch(() => null), { timeout: 15000 })
      .toEqual({ address: unslashed(origin + address), heading });
  };

  const targets = [
    ["a route with a query string", "/target?q=1", "/app/target?q=1", "target"],
    ["a route named like the base", "/app/x", "/app/app/x", "app-x"],
    ["the root route with a query string", "/?q=1", "/app/?q=1", "home"],
    ["an absolute url", `${origin}/app/target?q=2`, "/app/target?q=2", "target"],
  ] as const;

  it.each(targets)(
    "an action redirect to %s shows it without a document load",
    async (_name, to, address, heading) => {
      const { page, documents } = await openHome();
      await callAction(page, "routed", to);
      await landsOn(page, address, heading);
      expect(documents).toEqual([]);
      await page.close();
    },
    60000
  );

  it.each(targets)(
    "an action redirect without router hooks loads %s",
    async (_name, to, address, heading) => {
      const { page, documents } = await openHome();
      await callAction(page, "direct", to);
      await landsOn(page, address, heading);
      expect(documents[0]).toBe(origin + address);
      await page.close();
    },
    60000
  );

  it.each([
    ["#to-old", "/app/target?from=loader", "target"],
    ["#to-old-own", "/app/app/x", "app-x"],
  ])(
    "a loader redirect behind %s lands on %s",
    async (link, address, heading) => {
      const { page, documents } = await openHome();
      await page.click(link);
      await landsOn(page, address, heading);
      expect(documents).toEqual([]);
      await page.close();
    },
    60000
  );

  it("a navigation whose flight fails loads the document under the base, once", async () => {
    const { page, documents } = await openHome();
    // The router's fetch fails; the loaded document may fetch its own flight.
    let failed = 0;
    await page.route(`**/target/${FLIGHT}?q=1`, (route) =>
      failed++ === 0 ? route.abort() : route.continue()
    );
    await page.click("#to-target");
    await landsOn(page, "/app/target/?q=1", "target");
    expect(failed).toBeGreaterThan(0);
    expect(documents).toEqual([`${origin}/app/target/?q=1`]);
    await page.close();
  }, 60000);
}

describe.skipIf(!browserAvailable)("redirects under a base: dev server", () => {
  let server: ChildProcess | undefined;
  let browser: Browser;

  beforeAll(async () => {
    await setupFixture(devDir);
    await writeFile(
      join(devDir, "vite.config.ts"),
      `import { defineConfig } from "vite";\n` +
        `import { vitePluginReactServer } from "vite-plugin-react-server";\n` +
        `import { fileRouter } from "vite-plugin-react-server/router";\n` +
        `const fr = fileRouter("src/routes", {\n` +
        `  root: process.cwd(),\n` +
        `  rscOutputPath: ${JSON.stringify(FLIGHT)},\n` +
        `});\n` +
        `export default defineConfig({\n` +
        `  base: ${JSON.stringify(BASE)},\n` +
        `  cacheDir: ".vite",\n` +
        `  esbuild: { jsx: "automatic" },\n` +
        `  plugins: vitePluginReactServer({\n` +
        `    runner: ${JSON.stringify(mainLeg ? "main" : "isolated")},\n` +
        `    moduleBase: "src",\n` +
        `    Page: fr.Page,\n` +
        `    props: fr.props,\n` +
        `    routePatterns: fr.routePatterns,\n` +
        `    build: {\n` +
        `      pages: fr.build.pages,\n` +
        `      rscOutputPath: ${JSON.stringify(FLIGHT)},\n` +
        `    },\n` +
        `    moduleBasePath: "",\n` +
        `    moduleBaseURL: ${JSON.stringify(BASE)},\n` +
        `    projectRoot: process.cwd(),\n` +
        `  }),\n` +
        `});\n`
    );
    server = spawnViteDev({
      dir: devDir,
      port: DEV_PORT,
      env: {
        NODE_ENV: "development",
        NODE_OPTIONS: mainLeg ? "--conditions react-server" : "",
      },
    });
    server.stdout?.resume();
    server.stderr?.resume();
    await waitForServer(`http://localhost:${DEV_PORT}${BASE}`);
    browser = await chromium.launch();
    // The first load may reload once while Vite optimizes dependencies.
    const warmup = await browser.newPage();
    await warmup.goto(`http://localhost:${DEV_PORT}${BASE}`, {
      waitUntil: "networkidle",
    });
    await warmup.waitForSelector('[data-ready="yes"]', { timeout: 30000 });
    await new Promise((r) => setTimeout(r, 1500));
    await warmup.close();
  }, 120000);

  afterAll(async () => {
    await browser?.close();
    await stopViteDev(server);
    if (!process.env["KEEP_FIXTURE"])
      await rm(devDir, { recursive: true, force: true });
  });

  describeRedirects(`http://localhost:${DEV_PORT}`, () => browser);
});

type Handler = (request: Request) => Promise<Response>;

/** The built client's files, and the prerendered ones, by app-relative path. */
const builtFile = async (pathname: string): Promise<Response | null> => {
  const file = extname(pathname)
    ? pathname
    : `${pathname.replace(/\/$/, "")}/index.html`;
  for (const root of ["dist/static", "dist/client"]) {
    try {
      const body = await readFile(join(buildDir, root, file));
      const type = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript",
        ".css": "text/css",
        ".rsc": "text/x-component",
      }[extname(file)];
      return new Response(new Uint8Array(body), {
        headers: { "content-type": type ?? "application/octet-stream" },
      });
    } catch {
      /* the next root */
    }
  }
  return null;
};

/**
 * What a proxy does for a handler that serves an app at the root: takes the
 * base off the request path and passes the response through untouched.
 */
const mountedAtBase =
  (handler: Handler): Handler =>
  async (request) => {
    const url = new URL(request.url);
    if (`${url.pathname}/` === BASE) url.pathname = BASE;
    if (!url.pathname.startsWith(BASE))
      return new Response("outside base", { status: 404 });
    url.pathname = url.pathname.slice(BASE.length - 1);
    if (request.method === "GET") {
      const file = await builtFile(url.pathname);
      if (file) return file;
    }
    return handler(new Request(url, request));
  };

const importBuilt = (file: string) =>
  import(/* @vite-ignore */ pathToFileURL(join(buildDir, "dist", file)).href);

// The Node handler runs actions itself, so it needs the react-server
// condition; the other two render documents, so they need its absence.
const hosts: [string, () => Promise<Handler>][] = mainLeg
  ? [
      [
        "Node handler",
        async () => {
          const { createEdgeRenderHook } = await import(
            "vite-plugin-react-server/edge"
          );
          return mountedAtBase(
            createRequestHandler({
              staticDir: join(buildDir, "dist/static"),
              rscOutputPath: FLIGHT,
              render: createEdgeRenderHook(
                await importBuilt("server-edge/render.js"),
                { dynamic: ["/old/$to"] }
              ),
              action: {
                projectRoot: buildDir,
                serverRoot: join(buildDir, "dist/server"),
                base: BASE,
                rscOutputPath: FLIGHT,
              },
            })
          );
        },
      ],
    ]
  : [
      [
        "edge handler",
        async () => {
          const { createEdgeRequestHandler } = await import(
            "vite-plugin-react-server/edge"
          );
          const { renderFlightToHtml } = await importBuilt(
            "server-edge/consumer.js"
          );
          return mountedAtBase(
            createEdgeRequestHandler(
              await importBuilt("server-edge/render.js"),
              { renderFlightToHtml }
            )
          );
        },
      ],
      [
        "createHost, which takes the base off itself",
        async () => {
          const { createHost } = await import("vite-plugin-react-server/host");
          return createHost({ buildDir: join(buildDir, "dist") });
        },
      ],
    ];

describe.skipIf(!browserAvailable)("redirects under a base: built app", () => {
  let browser: Browser;

  beforeAll(async () => {
    await setupFixture(buildDir);
    await writeFile(
      join(buildDir, "build.mjs"),
      `import { createBuilder } from "vite";\n` +
        `import { vitePluginReactServer } from "vite-plugin-react-server";\n` +
        `import { fileRouter } from "vite-plugin-react-server/router";\n` +
        `const fr = fileRouter("src/routes", {\n` +
        `  root: process.cwd(),\n` +
        `  rscOutputPath: ${JSON.stringify(FLIGHT)},\n` +
        `  staticPaths: { "/old/$to": () => [] },\n` +
        `});\n` +
        `const builder = await createBuilder({\n` +
        `  configFile: false,\n` +
        `  root: process.cwd(),\n` +
        `  base: ${JSON.stringify(BASE)},\n` +
        `  mode: "production",\n` +
        `  esbuild: { jsx: "automatic" },\n` +
        `  plugins: vitePluginReactServer({\n` +
        `    runner: ${JSON.stringify(mainLeg ? "main" : "isolated")},\n` +
        `    transport: ${JSON.stringify(mainLeg ? "esm" : "webpack")},\n` +
        `    moduleBase: "src",\n` +
        `    Page: fr.Page,\n` +
        `    props: fr.props,\n` +
        `    routePatterns: fr.routePatterns,\n` +
        `    build: {\n` +
        `      pages: fr.build.pages,\n` +
        `      outDir: "dist",\n` +
        `      edge: true,\n` +
        `      rscOutputPath: ${JSON.stringify(FLIGHT)},\n` +
        `    },\n` +
        `    moduleBasePath: "",\n` +
        `    moduleBaseURL: ${JSON.stringify(BASE)},\n` +
        `    projectRoot: process.cwd(),\n` +
        `  }),\n` +
        `});\n` +
        `await builder.buildApp();\n` +
        `console.log("REDIRECT_BUILD_OK");\n` +
        `process.exit(0);\n`
    );
    const proc = spawnSync("node", ["build.mjs"], {
      cwd: buildDir,
      encoding: "utf8",
      timeout: 180000,
      env: {
        ...process.env,
        NODE_ENV: "production",
        NODE_OPTIONS: mainLeg ? "--conditions react-server" : "",
      },
    });
    expect(
      proc.stdout,
      `build failed (status ${proc.status}):\n${proc.stderr}`
    ).toContain("REDIRECT_BUILD_OK");
    browser = await chromium.launch();
  }, 240000);

  afterAll(async () => {
    await browser?.close();
    if (!process.env["KEEP_FIXTURE"])
      await rm(buildDir, { recursive: true, force: true });
  });

  describe.each(hosts)("%s", (_name, createHandler) => {
    let server: Server | undefined;

    beforeAll(async () => {
      server = createHttpServer(toNodeListener(await createHandler()));
      await new Promise<void>((r) => server!.listen(HOST_PORT, r));
    });
    afterAll(async () => {
      server?.closeAllConnections();
      await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    });

    describeRedirects(`http://localhost:${HOST_PORT}`, () => browser);

    it("a document request for a redirecting route answers with the based route", async () => {
      const response = await fetch(
        `http://localhost:${HOST_PORT}${BASE}old/own/`,
        { redirect: "manual", headers: { accept: "text/html" } }
      );
      // The render hook alone serves no documents under react-server.
      if (!mainLeg) {
        expect(response.headers.get("location")).toBe("/app/app/x");
      }
      await response.body?.cancel();
    });
  });

  it.skipIf(mainLeg)(
    "the edge handler's own routeBase and rscOutputPath win over the baked ones",
    async () => {
      const { createEdgeRequestHandler } = await import(
        "vite-plugin-react-server/edge"
      );
      const bundle = await importBuilt("server-edge/render.js");
      const { renderFlightToHtml } = await importBuilt(
        "server-edge/consumer.js"
      );
      const locations = async (
        overrides: { routeBase?: string; rscOutputPath?: string },
        flight: string
      ) => {
        const handler = createEdgeRequestHandler(bundle, {
          renderFlightToHtml,
          ...overrides,
        });
        const action = await handler(
          new Request("http://localhost/", {
            method: "POST",
            headers: {
              "content-type": "text/plain",
              "x-rsc-action": "src/actions.server.ts#go",
            },
            body: JSON.stringify(["/app/x"]),
          })
        );
        const loader = await handler(
          new Request(`http://localhost/old/own/${flight}`)
        );
        return [action, loader].map((r) => r.headers.get("location"));
      };

      expect(await locations({}, FLIGHT)).toEqual([
        `/app/app/x/${FLIGHT}`,
        `/app/app/x/${FLIGHT}`,
      ]);
      expect(
        await locations(
          { routeBase: "/other/", rscOutputPath: "other.rsc" },
          "other.rsc"
        )
      ).toEqual(["/other/app/x/other.rsc", "/other/app/x/other.rsc"]);
    }
  );
});
