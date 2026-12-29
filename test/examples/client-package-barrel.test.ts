import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { vitePluginReactServer } from "vite-plugin-react-server";
import { resolve, join } from "node:path";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { setupIndexHTML } from "../setup.js";
import { testUserOptions } from "../test-config.js";
import { getSharedBuild, type SharedBuildResult } from "./shared-build.js";
import { inlineImportIds } from "../rsc-stream.js";

/**
 * The published shape of a component library: a barrel without a directive
 * re-exports modules that each carry their own. The transform skips the
 * barrel, so the references must form in the modules behind it.
 */
const files: Record<string, string> = {
  "node_modules/fake-kit/package.json": JSON.stringify({
    name: "fake-kit",
    version: "1.0.0",
    type: "module",
    main: "index.js",
    exports: { ".": "./index.js" },
    peerDependencies: { react: "*" },
  }),
  "node_modules/fake-kit/index.js": `export { Counter } from "./Counter.js";
export { save } from "./actions.js";
export { heading } from "./heading.js";
`,
  "node_modules/fake-kit/heading.js": `export const heading = (name) => "kit:" + name;
`,
  // import.meta.env: Vite's dev server prepends code above the directive.
  "node_modules/fake-kit/Counter.js": `"use client";
import React from "react";
export function Counter({ label }) {
  const [count, setCount] = React.useState(0);
  return React.createElement("button", { "data-testid": "kit-counter", "data-mode": import.meta.env.MODE, onClick: () => setCount(count + 1) }, label, count);
}
`,
  "node_modules/fake-kit/actions.js": `"use server";
export async function save() { return "kit-server-only"; }
`,
  "src/components/Toolbar.client.tsx": `"use client";
import React from "react";
import { Counter, save } from "fake-kit";
export function Toolbar() {
  return <form action={async () => { await save(); }}><Counter label="toolbar" /></form>;
}
`,
  "src/page/page.tsx": `import React from "react";
import { Counter, heading, save } from "fake-kit";
import { Toolbar } from "../components/Toolbar.client.js";
export function Page() {
  return <form action={save}><h1>{heading("title")}</h1><Counter label="press" /><Toolbar /></form>;
}
`,
  "src/page/props.ts": `export const props = (url: string) => ({ url });`,
};

const setupProject = async (dir: string) => {
  await setupIndexHTML(dir);
  for (const [file, code] of Object.entries(files)) {
    await mkdir(resolve(dir, file, ".."), { recursive: true });
    await writeFile(resolve(dir, file), code);
  }
  // The server-reference proxy inside the package imports the plugin's runtime,
  // which an app has installed beside it.
  await symlink(
    resolve(__dirname, "../.."),
    resolve(dir, "node_modules/vite-plugin-react-server"),
    "dir"
  ).catch(() => {});
};

describe("client package barrel without a directive, build", () => {
  let build: SharedBuildResult;

  beforeAll(async () => {
    build = await getSharedBuild("client-package-barrel", "client-package-barrel", {
      setupProject,
      pages: ["/"],
      panicThreshold: "all_errors",
      verbose: false,
      clientPackages: ["fake-kit"],
    });
  }, 60_000);

  it("sends the component behind the barrel as a client reference", () => {
    expect(build.events.filter((e: any) => e.type === "route.error")).toHaveLength(0);
    const flight = inlineImportIds(
      build.rscFiles().map(([, content]) => content).join("\n")
    );
    expect(flight).toMatch(/I\["[^"]*Counter[^"]*",(?:\[[^\]]*\],)?"Counter"/);
    expect(flight).toContain("kit:title");
    expect(flight).toMatch(/actions[^"]*#save/);
  });

  it("prerenders both usages", () => {
    const html = build.htmlFiles()[0][1];
    expect(html.match(/data-testid="kit-counter"/g)).toHaveLength(2);
  });

  it("keeps the directive and the server function's body out of the browser", () => {
    const code = build.staticChunks().map(([, content]) => content).join("\n");
    expect(code).toContain("kit-counter");
    expect(code).not.toContain("use client");
    expect(code).not.toContain("kit-server-only");
  });
});

describe("client package barrel without a directive, dev", () => {
  const root = resolve(__dirname, "../fixtures/client-package-barrel-dev.test");
  const port = 3187;
  let server: ViteDevServer;

  beforeAll(async () => {
    await rm(root, { recursive: true, force: true });
    await setupProject(root);
    server = await createServer({
      mode: "test",
      root,
      logLevel: "error",
      cacheDir: join(process.cwd(), "node_modules", `.vite-test-${port}`),
      plugins: [
        vitePluginReactServer({
          ...testUserOptions,
          projectRoot: root,
          moduleBase: "src",
          clientPackages: ["fake-kit"],
          Page: () => `src/page/page.tsx`,
          props: () => `src/page/props.ts`,
        }),
      ],
      server: { port },
    });
    await server.listen();
  }, 60_000);

  afterAll(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      server?.close(),
      new Promise<void>((done) => {
        timer = setTimeout(done, 10_000);
      }),
    ]);
    clearTimeout(timer);
    await rm(root, { recursive: true, force: true });
  }, 30_000);

  const load = async (env: string, file: string) =>
    (await server.environments[env].transformRequest(
      `/node_modules/fake-kit/${file}`
    ))!.code;

  it("references the package's modules in the server environment", async () => {
    expect(await load("server", "Counter.js")).toContain("registerClientReference");
    expect(await load("server", "actions.js")).toContain("registerServerReference");
    expect(await load("server", "index.js")).not.toContain("registerClientReference");
  });

  it("runs the component in the ssr environment and stubs the server function", async () => {
    const counter = await load("ssr", "Counter.js");
    expect(counter).toContain("kit-counter");
    expect(counter).not.toContain("use client");
    const actions = await load("ssr", "actions.js");
    expect(actions).toContain("cannot run during SSR");
    expect(actions).not.toContain("kit-server-only");
  });

  it("serves the browser the component without its directive", async () => {
    const toolbar = (await server.environments.client.transformRequest(
      "/src/components/Toolbar.client.tsx"
    ))!.code;
    const url = toolbar.match(/from "([^"]*fake-kit[^"]*)"/)![1];
    const response = await fetch(`http://localhost:${port}${url}`);
    expect(response.status).toBe(200);
    const code = await response.text();
    expect(code).toContain("kit-counter");
    expect(code).not.toContain("registerClientReference");
    expect(code).not.toMatch(/^\s*["']use client["']/m);
  });

  it("serves the page's flight with the component referenced", async () => {
    const response = await fetch(`http://localhost:${port}/index.rsc`, {
      headers: { Accept: "text/x-component" },
    });
    expect(response.status).toBe(200);
    const flight = await response.text();
    expect(flight).toContain("kit:title");
    expect(flight).toMatch(/Counter/);
    expect(flight).not.toContain("useState");
  });
});
