import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTransformerPlugin } from "../../plugin/transformer/createTransformerPlugin.js";
import { userProjectRoot } from "../../plugin/root.js";

/**
 * The transform of a dependency that is inlined with `noExternal` and is not a
 * client package. Only a directive that leads the published file makes it a
 * server or client module; code Vite puts above it does not change that.
 */
const dir = join(userProjectRoot, "node_modules/.vprs-vendor-directive-test");

const makeTransform = (command: "serve" | "build") => {
  const plugin = createTransformerPlugin({
    name: "dynamic",
    allowedEnvironments: ["client", "ssr", "server"],
  })({ clientPackages: [] } as any) as any;
  plugin.configResolved({
    command,
    mode: "test",
    base: "/",
    root: userProjectRoot,
    build: {},
    logger: console,
  });
  return (code: string, file: string) =>
    plugin.transform.handler.call(
      { environment: { name: "server", logger: console } },
      code,
      join(dir, file),
      { moduleType: "js" }
    );
};

beforeAll(() => mkdir(dir, { recursive: true }));
afterAll(() => rm(dir, { recursive: true, force: true }));

const env = `import.meta.env = {"MODE":"development"};`;

describe.each(["serve", "build"] as const)("a noExternal dependency, %s", (command) => {
  it.each([
    [
      "an inline directive beside an unmarked export",
      `export async function save() { "use server"; return 1; }\nexport async function internalDelete() { return 2; }\nexport const LIMIT = 1;\n`,
    ],
    [
      "a nested directive",
      `export function make() { return async () => { "use server"; return 1; }; }\n`,
    ],
    [
      "a directive in the middle of a concatenated bundle",
      `export const a = 1;\n"use client";\nexport const B = () => null;\n`,
    ],
    [
      "a misplaced directive below import.meta.env",
      `const env = import.meta.env;\n"use client";\nexport const B = () => env.MODE;\n`,
    ],
    [
      "a directive below a #! line",
      `#!/usr/bin/env node\n"use server";\nexport async function save() { return 1; }\n`,
    ],
  ])("is left alone with %s", async (_name, source) => {
    await writeFile(join(dir, "module.js"), source);
    expect(await makeTransform(command)(source, "module.js")).toBeNull();
    if (!source.startsWith("#!")) {
      expect(await makeTransform(command)(env + source, "module.js")).toBeNull();
    }
  });

  it("is a client reference when its directive is below code Vite prepends", async () => {
    const source = `"use client";\nexport const B = () => import.meta.env;\n`;
    await writeFile(join(dir, "client.js"), source);
    const result = await makeTransform(command)(env + source, "client.js");
    expect(result?.code).toContain("registerClientReference(");
  });
});
