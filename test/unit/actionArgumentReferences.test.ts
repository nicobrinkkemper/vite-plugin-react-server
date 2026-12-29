/**
 * The sealed gate decides which modules an action request may load. That must
 * hold for the ARGUMENTS too: a flight reply can name a server reference
 * inside them, and the esm transport resolves one with a raw `import()` of the
 * named path, checked against nothing but a prefix. Driven through
 * createRequestHandler, on the built handler, with the real transport.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFromReadableStream,
  encodeReply,
} from "react-server-dom-esm/client.edge";
import { createRequestHandler } from "../../dist/plugin/helpers/createRequestHandler.server.js";
import {
  escapePrefix,
  fileUrl,
  formActionBodies,
  plantModule,
  referenceBodies,
  settle,
} from "../helpers/plantedModule.js";

const ACTION = "src/actions.server.ts#echo";
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "vprs-action-args-"));
  await mkdir(join(dir, "dist/server/.vite"), { recursive: true });
  await writeFile(
    join(dir, "dist/server/actions.mjs"),
    `export async function echo(...args) {\n` +
      `  const values = args.slice(0, -1);\n` +
      `  const first = await values[0];\n` +
      `  if (first instanceof File) return { name: first.name, text: await first.text(), when: values[1] };\n` +
      `  if (first instanceof FormData) return { field: first.get("field") };\n` +
      `  return "Hello " + first;\n` +
      `}\n` +
      `Object.defineProperties(echo, {\n` +
      `  $$typeof: { value: Symbol.for("react.server.reference") },\n` +
      `  $$id: { value: ${JSON.stringify(ACTION)} },\n` +
      `  $$bound: { value: null },\n` +
      `});\n`
  );
  await writeFile(
    join(dir, "dist/server/.vite/manifest.json"),
    JSON.stringify({ "src/actions.server.ts": { file: "actions.mjs" } })
  );
});

afterAll(() => rm(dir, { recursive: true, force: true }));

function post(
  moduleBasePath: string | undefined,
  body: string | FormData,
  headers: Record<string, string> = { "x-rsc-action": ACTION }
) {
  const handler = createRequestHandler({
    staticDir: join(dir, "dist/static"),
    action: { projectRoot: dir, moduleBasePath } as never,
  });
  return handler(
    new Request("https://example.test/", {
      method: "POST",
      headers,
      body,
    })
  );
}

const decode = async (res: Response) =>
  (await createFromReadableStream(res.body as ReadableStream, {
    moduleBaseURL: "/",
  })) as { returnValue?: any; error?: { message: string } };

describe.each([
  ["the default", undefined],
  ["'/'", "/"],
  ["''", ""],
  ["a prefix", "/app/"],
])("action arguments with moduleBasePath %s", (_label, moduleBasePath) => {
  it.each(Object.entries(referenceBodies))(
    "never import a module named by %s",
    async (_place, bodyFor) => {
      const planted = await plantModule(join(dir, "planted"));
      const ids = [planted.path];
      if (moduleBasePath === "") ids.push(fileUrl(planted.path));
      if (moduleBasePath === "/app/")
        ids.push(escapePrefix(moduleBasePath, planted.path));
      for (const id of ids) {
        await (await post(moduleBasePath, bodyFor(`${id}#mark`))).text();
        await settle();
        expect({ id, imported: planted.imported(), called: planted.called() })
          .toEqual({ id, imported: false, called: false });
      }
    }
  );

  it.each(Object.entries(formActionBodies))(
    "never import a module named by %s",
    async (_place, bodyFor) => {
      const planted = await plantModule(join(dir, "planted"));
      const body = () => bodyFor(`${planted.path}#mark`);
      expect((await post(moduleBasePath, body(), {})).status).toBe(404);
      expect((await post(moduleBasePath, body())).status).toBe(500);
      await settle();
      expect(planted.imported()).toBe(false);
    }
  );

  it("never evaluate a data: URL", async () => {
    const planted = await plantModule(join(dir, "planted"));
    const body = referenceBodies["an argument"](`${planted.dataUrl}#mark`);
    await (await post(moduleBasePath, body)).text();
    await settle();
    expect(planted.imported()).toBe(false);
  });

  it("answer a reference with a readable error", async () => {
    const res = await post(
      moduleBasePath,
      referenceBodies["an argument"]("/src/actions.server.ts#echo")
    );
    expect(res.status).toBe(500);
    expect((await decode(res)).error?.message).toMatch(
      /server reference.*argument/i
    );
  });

  it("still decode plain values, FormData, File and Date", async () => {
    const send = async (args: unknown[]) => {
      const res = await post(
        moduleBasePath,
        (await encodeReply(args)) as string | FormData
      );
      expect(res.status).toBe(200);
      return (await decode(res)).returnValue;
    };
    expect(await send(["world"])).toBe("Hello world");
    // A plain string that merely looks like the marker is escaped on the wire.
    expect(await send(["$h1"])).toBe("Hello $h1");
    const fields = new FormData();
    fields.set("field", "value");
    expect(await send([fields])).toEqual({ field: "value" });
    const when = new Date("2026-08-19T12:00:00.000Z");
    expect(await send([new File(["hi"], "a.txt"), when])).toEqual({
      name: "a.txt",
      text: "hi",
      when,
    });
  });
});
