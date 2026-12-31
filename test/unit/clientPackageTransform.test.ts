import { describe, it, expect, vi, beforeEach } from "vitest";

// Counts the modules that reach rsl's transformer.
const transformed = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("../../plugin/loader/createTransformer.js", async (importOriginal) => {
  const original = await importOriginal<any>();
  return {
    ...original,
    createTransformer: (options: any) => {
      const run = original.createTransformer(options);
      return (code: string, id: string, moduleId: string) => {
        transformed.ids.push(id);
        return run(code, id, moduleId);
      };
    },
  };
});

const { createTransformerPlugin } = await import(
  "../../plugin/transformer/createTransformerPlugin.js"
);
const { userProjectRoot } = await import("../../plugin/root.js");

const id = `${userProjectRoot}/node_modules/some-ui/dist/index.js`;
const environments = ["client", "ssr", "server"] as const;

const makeTransform = (options: Record<string, unknown> = {}) => {
  const plugin = createTransformerPlugin({
    name: "dynamic",
    allowedEnvironments: ["client", "ssr", "server"],
  })({ clientPackages: ["some-ui"], ...options } as any) as any;
  // Resolves the options for this instance, past the cache other tests filled.
  plugin.configResolved({
    command: "serve",
    mode: "test",
    base: "/",
    root: userProjectRoot,
    build: {},
    logger: console,
  });
  return (env: string, code: string, moduleId = id) =>
    plugin.transform.handler.call(
      { environment: { name: env, logger: console } },
      code,
      moduleId,
      { moduleType: "js" }
    );
};

beforeEach(() => {
  transformed.ids.length = 0;
});

describe.each(environments)("a client package's module in the %s environment", (env) => {
  it.each([
    ["an icon", `import { createElement } from "react";\nexport const Icon = () => createElement("svg");\n`],
    ["a barrel", `export { Button } from "./Button.js";\nexport * from "./Card.js";\n`],
    ["the words in a comment", `// not "use client"\nexport const a = 1;\n`],
    ["the words in a string", `export const message = 'add "use server" to the file';\n`],
    [
      "the words below code Vite prepends",
      `import.meta.env = {"MODE":"development"};export const message = "use client";\n`,
    ],
  ])("skips the transform without a directive: %s", async (_name, code) => {
    expect(await makeTransform()(env, code)).toBeNull();
    expect(transformed.ids).toEqual([]);
  });

  it("transforms a 'use client' module", async () => {
    const code = `/*! lib */\n"use client";\nimport { useState } from "react";\nexport function Button() { useState(0); return null; }\n`;
    const result = await makeTransform()(env, code);
    expect(transformed.ids).toHaveLength(1);
    if (env === "server") {
      expect(result.code).toContain("registerClientReference(");
      expect(result.code).not.toContain("useState");
    } else {
      expect(result.code).not.toContain("use client");
      expect(result.code).toContain("useState(0)");
    }
  });

  it("transforms a 'use server' module", async () => {
    const code = `"use server";\nexport async function save() { return "secret"; }\n`;
    const result = await makeTransform()(env, code);
    if (env === "server") {
      expect(result.code).toContain("registerServerReference(save");
    } else {
      expect(result.code).not.toContain("secret");
      expect(result.code).toContain(
        env === "client" ? "createServerReference(" : "cannot run during SSR"
      );
    }
  });
});

describe("a client package's directive that is not the first statement", () => {
  it.each([
    `import.meta.env = {"MODE":"development"};"use client";\nexport function Button() { return import.meta.env.MODE; }\n`,
    `import __vite__cjsImport0_react from "/react.js"; const useState = __vite__cjsImport0_react["useState"];\n"use client";\nexport function Button() { return useState(0); }\n`,
  ])("is found below the code Vite prepends in dev", async (code) => {
    const result = await makeTransform()("server", code);
    expect(result?.code).toContain("registerClientReference(");
  });

  it("is found in an exported function", async () => {
    const code = `export async function save() {\n  "use server";\n  return 1;\n}\n`;
    const result = await makeTransform()("server", code);
    expect(result?.code).toContain("registerServerReference(save");
  });
});

it("leaves a client package's module to the project's isClientComponentByName", async () => {
  const transform = makeTransform({
    loader: { isClientComponentByName: (name: string) => name.includes("some-ui") },
  });
  const result = await transform("server", `export function Button() { return null; }\n`);
  expect(result?.code).toContain("registerClientReference(");
});

it.each(environments)("still runs the transform on app source in %s", async (env) => {
  const transform = makeTransform();
  await transform(env, `export const a = 1;\n`, `${userProjectRoot}/src/plain.ts`);
  await transform(env, `"use client";\nexport const B = () => null;\n`, `${userProjectRoot}/src/B.tsx`);
  expect(transformed.ids).toHaveLength(2);
});
