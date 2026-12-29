/**
 * The webpack half of actionArgumentReferences.test.ts. Its own file because
 * React registers one RSC renderer per module registry (see
 * actionFlightCodecWebpack.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleServerActionRequest } from "../../dist/plugin/helpers/handleServerAction.server.js";
import {
  plantModule,
  referenceBodies,
  settle,
} from "../helpers/plantedModule.js";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "vprs-action-args-webpack-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const post = (moduleBasePath: string, body: FormData | string) =>
  handleServerActionRequest(
    new Request("https://example.test/", {
      method: "POST",
      headers: { "x-rsc-action": "src/actions.ts#run" },
      body,
    }),
    {
      projectRoot: process.cwd(),
      devOpen: true,
      ssrLoadModule: async () => ({ run: async (value: unknown) => `Hello ${await value}` }),
      transport: "webpack",
      moduleBasePath,
    } as never
  );

describe.each(["/", "", "/app/"])(
  "webpack action arguments with moduleBasePath '%s'",
  (moduleBasePath) => {
    it.each(Object.entries(referenceBodies))(
      "never import a module named by %s",
      async (_place, bodyFor) => {
        const planted = await plantModule(dir);
        for (const id of [planted.path, planted.dataUrl]) {
          await (await post(moduleBasePath, bodyFor(`${id}#mark`))).text();
          await settle();
          expect(planted.imported()).toBe(false);
          expect(planted.called()).toBe(false);
        }
      }
    );

    it("answer a reference with a readable error", async () => {
      const res = await post(
        moduleBasePath,
        referenceBodies["an argument"]("/src/actions.ts#run")
      );
      expect(res.status).toBe(500);
      expect(await res.text()).toMatch(/server reference.*argument/i);
    });
  }
);
