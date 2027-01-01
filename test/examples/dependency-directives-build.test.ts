import { describe, it, expect, beforeAll } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { setupIndexHTML } from "../setup.js";
import { getSharedBuild, type SharedBuildResult } from "./shared-build.js";

/**
 * A dependency inlined with `noExternal`, not a client package, that marks one
 * function `"use server"` inline and ships a bundle with a directive in its
 * middle. The build must not take either for a file-level directive: that
 * would register every export as a server function.
 */
const files: Record<string, string> = {
  "node_modules/plain-dep/package.json": JSON.stringify({
    name: "plain-dep",
    version: "1.0.0",
    type: "module",
    exports: { "./inline": "./inline.js", "./bundle": "./bundle.js", "./actions": "./actions.js" },
  }),
  "node_modules/plain-dep/inline.js": `export async function save() { "use server"; return "saved"; }
export async function internalDelete() { return "deleted"; }
export const LIMIT = 1;
export const make = () => async () => { "use server"; return LIMIT; };
`,
  "node_modules/plain-dep/bundle.js": `export const title = "bundle title";
"use client";
export const Heading = () => title;
`,
  "node_modules/plain-dep/actions.js": `"use server";
export async function marked() { return "marked"; }
`,
  "src/page/page.tsx": `import React from "react";
import { save, internalDelete, LIMIT, make } from "plain-dep/inline";
import { Heading } from "plain-dep/bundle";
import { marked } from "plain-dep/actions";
export const Page = () => (
  <main data-kinds={[save, internalDelete, make, marked].map((f) => String((f as any).$$typeof)).join()}>
    {LIMIT}<Heading />
  </main>
);
`,
  "src/page/props.ts": `export const props = (url: string) => ({ url });`,
};

describe("a noExternal dependency's directives in the build", () => {
  let build: SharedBuildResult;

  beforeAll(async () => {
    build = await getSharedBuild("dependency-directives-build", "dependency-directives-build", {
      setupProject: async (dir: string) => {
        await setupIndexHTML(dir);
        for (const [file, code] of Object.entries(files)) {
          await mkdir(resolve(dir, file, ".."), { recursive: true });
          await writeFile(resolve(dir, file), code);
        }
      },
      pages: ["/"],
      panicThreshold: "all_errors",
      verbose: false,
      clientPackages: [],
      siblingPlugins: [
        {
          name: "test:inline-plain-dep",
          enforce: "pre",
          config: () => ({ ssr: { noExternal: [/plain-dep/] } }),
        },
      ],
    });
  }, 60_000);

  it("registers only the functions of a file-level directive", () => {
    const html = build.htmlFiles()[0]![1];
    const kinds = html.match(/data-kinds="([^"]*)"/)![1];
    expect(kinds).toBe("undefined,undefined,undefined,Symbol(react.server.reference)");
    expect(html).toContain("bundle title");
  });

  // In a process of its own: the built modules import the server transport,
  // which needs the react-server condition.
  it("has a sealed gate that refuses the unmarked export", async () => {
    const outDir = (await readdir(build.testDir)).find((name) => name.startsWith("dist-"))!;
    const serverRoot = resolve(build.testDir, outDir, "server");
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--conditions",
        "react-server",
        "--input-type=module",
        "-e",
        `import { readFileSync } from "node:fs";
import { createSealedServerReferenceGate } from "vite-plugin-react-server/references";
const serverRoot = ${JSON.stringify(serverRoot)};
const serverManifest = JSON.parse(readFileSync(serverRoot + "/.vite/manifest.json", "utf8"));
const gate = createSealedServerReferenceGate({ serverRoot, serverManifest });
const call = (id) =>
  gate.resolveServerReference("node_modules/plain-dep/" + id).then((fn) => fn(), () => "refused");
console.log(JSON.stringify([await call("actions.js#marked"), await call("inline.js#internalDelete")]));`,
      ],
      { cwd: resolve(__dirname, "../.."), env: { ...process.env, NODE_OPTIONS: "" } }
    );
    expect(JSON.parse(stdout)).toEqual(["marked", "refused"]);
  });
});
