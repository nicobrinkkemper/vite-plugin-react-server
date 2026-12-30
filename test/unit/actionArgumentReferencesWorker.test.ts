/**
 * The rsc-worker half of actionArgumentReferences.test.ts: the real worker
 * thread, spawned from dist, decodes the arguments itself.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { createWorker } from "../../dist/plugin/worker/createWorker.js";
import {
  escapePrefix,
  plantModule,
  referenceBodies,
  settle,
} from "../helpers/plantedModule.js";

const silentLogger = { info() {}, warn() {}, error() {} } as never;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "vprs-action-args-worker-"));
  await writeFile(
    join(dir, "actions.mjs"),
    `export async function echo(argument) {\n` +
      `  const value = await argument;\n` +
      `  if (value instanceof FormData) return "file " + (await value.get("file").text());\n` +
      `  return "Hello " + value;\n` +
      `}\n`
  );
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe.each([
  ["esm", "/"],
  ["esm", ""],
  ["esm", "/app/"],
  ["webpack", "/"],
  ["webpack", ""],
] as const)(
  "rsc-worker action arguments (%s, moduleBasePath '%s')",
  (transport, moduleBasePath) => {
    let worker: Worker;
    beforeAll(async () => {
      const created = await createWorker({
        projectRoot: process.cwd(),
        currentCondition: "react-client",
        reverseCondition: "react-server",
        mode: "development",
        logger: silentLogger,
        workerData: {
          userOptions: { projectRoot: dir, moduleBasePath, transport },
          resolvedConfig: { logLevel: "silent" },
          configEnv: { command: "serve", mode: "development" },
        },
      } as never);
      if (created.type !== "success")
        throw created.error ?? new Error(created.reason);
      worker = created.worker;
    });
    afterAll(() => worker?.terminate());

    const send = async (body: FormData | string) => {
      const wire = new Request("https://example.test/", {
        method: "POST",
        body,
      });

      const id = `actions.mjs#echo`;
      const answer = new Promise<any>((resolve) => {
        const onMessage = (message: any) => {
          if (message.type !== "SERVER_ACTION_RESPONSE" && message.type !== "ERROR")
            return;
          worker.off("message", onMessage);
          resolve(message);
        };
        worker.on("message", onMessage);
      });
      worker.postMessage({
        type: "SERVER_ACTION",
        id,
        ...(typeof body === "string"
          ? { body }
          : {
              body: new Uint8Array(await wire.arrayBuffer()),
              contentType: wire.headers.get("content-type")!,
            }),
      });
      return JSON.stringify(await answer);
    };

    it.each(Object.entries(referenceBodies))(
      "never import a module named by %s",
      async (_place, bodyFor) => {
        const planted = await plantModule(join(dir, "planted"));
        const ids = [planted.path, planted.dataUrl];
        if (moduleBasePath === "/app/")
          ids.push(escapePrefix(moduleBasePath, planted.path));
        for (const id of ids) {
          await send(bodyFor(`${id}#mark`));
          await settle();
          expect({ id, imported: planted.imported(), called: planted.called() })
            .toEqual({ id, imported: false, called: false });
        }
      }
    );

    it("still decode a string and FormData", async () => {
      const text = new FormData();
      text.set("0", `["world"]`);
      expect(await send(text)).toContain("Hello world");
      const upload = new FormData();
      upload.set("0", `["$K1"]`);
      upload.set("_1_file", new File(["hi"], "a.txt"));
      expect(await send(upload)).toContain("file hi");
    });
  }
);
