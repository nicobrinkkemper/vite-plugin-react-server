import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { vitePluginReactServer } from "vite-plugin-react-server";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { setupIndexHTML } from "../setup.js";
import { testUserOptions } from "../test-config.js";

/**
 * Two installed packages of the same shape: `fake-kit` is a client package,
 * `plain-dep` is only inlined with `noExternal`. The dev server must honour
 * the directives of both.
 */
const packages = ["fake-kit", "plain-dep"];

const packageFiles = (name: string): Record<string, string> => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({
    name,
    version: "1.0.0",
    type: "module",
    exports: { ".": "./index.js", "./actions": "./actions.js" },
  }),
  [`node_modules/${name}/index.js`]: `export { Counter } from "./Counter.js";
export { save } from "./actions.js";
`,
  // The whole `import.meta.env` object: Vite cannot replace it in place, so it
  // prepends an assignment, above the directive.
  [`node_modules/${name}/Counter.js`]: `"use client";
import React from "react";
const env = import.meta.env;
export function Counter() {
  const [count] = React.useState(0);
  return React.createElement("b", { "data-mode": env.MODE }, count);
}
`,
  [`node_modules/${name}/actions.js`]: `"use server";
export async function save(value) { return "${name} server-only " + value; }
export default async function reset() { return "${name} server-only reset"; }
async function del() { return "${name} server-only delete"; }
export { del as delete };
`,
});

const files: Record<string, string> = {
  ...packageFiles("fake-kit"),
  ...packageFiles("plain-dep"),
  "src/actions.ts": `"use server";
export async function local(n: number) { return "server-only " + n; }`,
  "src/Toolbar.client.tsx": `"use client";
import React from "react";
import { local } from "./actions.js";
${packages
  .map(
    (name, i) => `import { save as save${i} } from "${name}";
import reset${i} from "${name}/actions";
`
  )
  .join("")}
export const Toolbar = () => <form action={async () => { await save0(1); await save1(1); await reset0(); await reset1(); }} />;
`,
  "src/page/page.tsx": `import React from "react";
import { Counter as Kit } from "fake-kit";
import { Counter as Plain } from "plain-dep";
import { Toolbar } from "../Toolbar.client.js";
export const Page = () => <div><Kit /><Plain /><Toolbar /></div>;
`,
  "src/page/props.ts": `export const props = (url: string) => ({ url });`,
};

describe.each([
  { how: "pre-bundled", exclude: [] as string[], port: 3191, hoisted: false },
  { how: "served as their own files", exclude: packages, port: 3192, hoisted: false },
  { how: "pre-bundled, hoisted", exclude: [] as string[], port: 3193, hoisted: true },
  { how: "served as their own files, hoisted", exclude: packages, port: 3194, hoisted: true },
])("directives of dependencies in dev, $how", ({ exclude, port, hoisted }) => {
  // Where node_modules is: the project itself, or the monorepo above it.
  let install: string;
  let root: string;
  const origin = `http://localhost:${port}`;
  let server: ViteDevServer;

  beforeAll(async () => {
    // The monorepo is outside this repository: below it, Node would find what
    // the repository's own node_modules has and a real monorepo lacks.
    install = hoisted
      ? await realpath(await mkdtemp(join(tmpdir(), "dependency-directives-")))
      : resolve(__dirname, `../fixtures/dependency-directives-${port}.test`);
    root = hoisted ? join(install, "apps/web") : install;
    if (!hoisted) await rm(install, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    await setupIndexHTML(root);
    for (const [file, code] of Object.entries(files)) {
      const target = resolve(file.startsWith("node_modules/") ? install : root, file);
      await mkdir(resolve(target, ".."), { recursive: true });
      await writeFile(target, code);
    }
    await symlink(
      resolve(__dirname, "../.."),
      resolve(install, "node_modules/vite-plugin-react-server"),
      "dir"
    ).catch(() => {});
    if (hoisted) {
      for (const name of ["react", "react-dom"]) {
        await symlink(
          resolve(__dirname, "../../node_modules", name),
          join(install, "node_modules", name),
          "dir"
        );
      }
    }
    server = await createServer({
      mode: "test",
      root,
      logLevel: "error",
      cacheDir: join(root, "node_modules/.vite"),
      optimizeDeps: { exclude },
      plugins: [
        {
          name: "test:inline-plain-dep",
          enforce: "pre",
          config: () => ({ ssr: { noExternal: [/plain-dep/] } }),
        },
        vitePluginReactServer({
          ...testUserOptions,
          projectRoot: root,
          moduleBase: "src",
          clientPackages: ["fake-kit"],
          Page: () => `src/page/page.tsx`,
          props: () => `src/page/props.ts`,
        }),
      ],
      server: { port, fs: { allow: [resolve(__dirname, "../.."), install] } },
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
    if (install) await rm(install, { recursive: true, force: true });
  }, 30_000);

  // Every module the browser loads for the Toolbar's imports of the packages,
  // up to the proxies' own imports.
  const browserModules = async () => {
    const modules = new Map<string, string>();
    const visit = async (url: string) => {
      if (modules.has(url)) return;
      const response = await fetch(origin + url);
      expect(response.status, url).toBe(200);
      const code = (await response.text()).replace(/\/\/# sourceMappingURL.*/s, "");
      modules.set(url, code);
      for (const [, next] of code.matchAll(/(?:from|import)\s*"([^"]+)"/g)) {
        // Vite 6 and 7 put what two entries share in a chunk of its own.
        if (/fake-kit|plain-dep|\/deps\/chunk-/.test(next)) await visit(next);
      }
    };
    await visit("/src/Toolbar.client.tsx");
    return modules;
  };

  it("resolves the browser imports of a local action without a .server suffix", async () => {
    const response = await fetch(origin + "/src/actions.ts");
    expect(response.status).toBe(200);
    const code = (await response.text()).split("//# sourceMappingURL")[0];
    expect(code).not.toContain("server-only");
    expect(code).not.toMatch(/from\s*["'](?:react-server-dom-|vite-plugin-react-server)/);
    const id = code.match(/createServerReference\("([^"]+#local)"/)?.[1];
    expect(id).toBeTruthy();
    const registered = await server.environments.server.transformRequest(join(root, "src/actions.ts"));
    expect(registered?.code).toContain(`"${id!.split("#")[0]}", "local"`);

    const result = await fetch(origin + "/", {
      method: "POST",
      headers: {
        Accept: "text/x-component",
        "Content-Type": "application/json",
        "x-rsc-action": id!,
      },
      body: "[7]",
    });
    expect(await result.text()).toContain("server-only 7");

    await writeFile(
      join(root, "src/actions.ts"),
      files["src/actions.ts"] + "\nexport async function added() { return 1; }"
    );
    await vi.waitFor(async () => {
      const updated = await fetch(origin + "/src/actions.ts");
      expect(await updated.text()).toContain("#added");
    }, { timeout: 5000 });
  });

  it("takes the route to the browser this suite is about", async () => {
    const urls = [...(await browserModules()).keys()];
    for (const name of packages) {
      expect(urls).toContainEqual(
        expect.stringMatching(
          exclude.length > 0
            ? new RegExp(`/node_modules/${name}/actions\\.js\\?v=`)
            : new RegExp(`^/node_modules/\\.vite/deps/${name}\\.js\\?v=`)
        )
      );
    }
  });

  it.each(packages)("gives the browser a proxy for %s's server functions", async (name) => {
    const code = [...(await browserModules()).values()].join("\n");
    expect(code).not.toContain("server-only");
    expect(code).not.toMatch(/from\s*"(?:virtual:|react-server-dom-esm|vite-plugin-react-server)/);
    for (const [exportName, args, result] of [
      ["save", [7], `${name} server-only 7`],
      ["default", [], `${name} server-only reset`],
      ["delete", [], `${name} server-only delete`],
    ] as const) {
      const id = code.match(
        new RegExp(`createServerReference\\("([^"]*${name}/actions\\.js#${exportName})"`)
      )?.[1];
      // The id the server registers the function under.
      const registered = (await server.environments.server.transformRequest(
        join(install, `node_modules/${name}/actions.js`)
      ))!.code;
      expect(registered).toContain(`"${id!.split("#")[0]}", "${exportName}"`);
      const response = await fetch(`${origin}/`, {
        method: "POST",
        headers: {
          Accept: "text/x-component",
          "Content-Type": "application/json",
          "x-rsc-action": id!,
        },
        body: JSON.stringify(args),
      });
      expect(await response.text()).toContain(result);
    }
  });

  it.each(packages)("references %s's component that reads import.meta.env", async (name) => {
    const code = (await server.environments.server.transformRequest(
      join(install, `node_modules/${name}/Counter.js`)
    ))!.code;
    expect(code).toContain("registerClientReference");
    expect(code).not.toContain("useState");
  });
});
