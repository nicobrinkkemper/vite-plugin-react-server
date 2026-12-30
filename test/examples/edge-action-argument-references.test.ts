/**
 * The baked edge bundle's half of actionArgumentReferences.test.ts: the bundle
 * carries its own copy of the transport and its own decode call, so the built
 * artifact is what gets driven, through createRequestHandler.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { encodeReply } from "react-server-dom-esm/client.edge";
import { doBuild } from "../doBuild.js";
import {
  escapePrefix,
  fileUrl,
  plantModule,
  referenceBodies,
  settle,
} from "../helpers/plantedModule.js";

const root = resolve(
  __dirname,
  "../fixtures/edge-action-argument-references.test"
);

afterAll(() => rm(root, { recursive: true, force: true }));

describe.each([
  ["esm", "/", "root"],
  ["esm", "", "empty"],
  ["esm", "/app/", "prefix"],
  ["webpack", "", "webpack"],
] as const)(
  "edge bundle action arguments (%s, moduleBasePath '%s')",
  (transport, moduleBasePath, name) => {
    const dir = join(root, name);
    let handler: (request: Request) => Promise<Response>;

    beforeAll(async () => {
      await rm(dir, { recursive: true, force: true });
      await mkdir(join(dir, "src/page"), { recursive: true });
      await writeFile(
        join(dir, "src/actions.server.ts"),
        `"use server";\n` +
          `export async function echo(argument: unknown) {\n` +
          `  const value = await argument;\n` +
          `  return value instanceof File ? "file " + (await value.text()) : "Hello " + value;\n` +
          `}\n`
      );
      await writeFile(
        join(dir, "src/page/page.tsx"),
        `import React from "react";\n` +
          `import { echo } from "../actions.server.js";\n` +
          `export const Page = () => <form action={echo as never}>edge</form>;\n`
      );
      await writeFile(
        join(dir, "src/page/props.ts"),
        `export const props = () => ({});\n`
      );
      await writeFile(join(dir, "src/client.tsx"), `export {};\n`);
      await writeFile(
        join(dir, "index.html"),
        `<!DOCTYPE html><html><head></head><body><div id="root"></div>` +
          `<script type="module" src="/src/client.tsx"></script></body></html>`
      );
      await symlink(
        resolve(__dirname, "../../node_modules"),
        join(dir, "node_modules"),
        "dir"
      );
      await doBuild({
        projectRoot: dir,
        transport,
        moduleBasePath,
        build: { pages: ["/"], outDir: "dist", edge: true },
      } as never);
      // Loaded by Node itself: vitest would inline the bundle and rewrite the
      // very import() under test.
      const bundle = createRequire(import.meta.url)(
        join(dir, "dist/server-edge/render.js")
      );
      const { createRequestHandler } = await import(
        "vite-plugin-react-server/request-handler"
      );
      handler = createRequestHandler({
        staticDir: join(dir, "dist/static"),
        action: bundle.handleRouteAction,
      });
    }, 180_000);

    const post = (body: string | FormData) =>
      handler(
        new Request("https://example.test/", {
          method: "POST",
          headers: { "x-rsc-action": "src/actions.server.ts#echo" },
          body,
        })
      );

    it.each(Object.entries(referenceBodies))(
      "never import a module named by %s",
      async (_place, bodyFor) => {
        const planted = await plantModule(join(dir, "planted"));
        const ids = [planted.path, fileUrl(planted.path), planted.dataUrl];
        if (moduleBasePath === "/app/")
          ids.push(escapePrefix(moduleBasePath, planted.path));
        for (const id of ids) {
          await (await post(bodyFor(`${id}#mark`))).text();
          await settle();
          expect({ id, imported: planted.imported(), called: planted.called() })
            .toEqual({ id, imported: false, called: false });
        }
      }
    );

    it("answer a reference with a readable error", async () => {
      const res = await post(
        referenceBodies["an argument"]("/src/actions.server.ts#echo")
      );
      expect(res.status).toBe(500);
      expect(await res.text()).toMatch(/server reference.*argument/i);
    });

    it("still decode a string and a File", async () => {
      const text = await post((await encodeReply(["world"])) as string);
      expect(text.status).toBe(200);
      expect(await text.text()).toContain("Hello world");
      const upload = await post(
        (await encodeReply([new File(["hi"], "a.txt")])) as FormData
      );
      expect(await upload.text()).toContain("file hi");
    });
  }
);
