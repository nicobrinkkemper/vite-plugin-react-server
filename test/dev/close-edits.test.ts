import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { mkdir, open, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { vitePluginReactServer } from "vite-plugin-react-server";
import {
  getCondition,
  REACT_CONDITION,
} from "../../plugin/config/getCondition.js";
import { watchTrailingChanges } from "../../plugin/dev-server/devPluginShared.js";

// Two edits of one file close together: the browser must be told about the
// second one too, or the page keeps showing the first until the next save.
// The real file watcher is part of what is tested, since it mutes a file for
// 50 ms after each change it reports.
const mainLeg = getCondition() === REACT_CONDITION.server;
const testDir = resolve(
  __dirname,
  `../fixtures/close-edits-${mainLeg ? "server" : "client"}.test`
);
const PAGE = join(testDir, "src/page/page.tsx");
const UPDATE_EVENT = "vite-plugin-react-server:server-component-update";

const pageShowing = (text: string) =>
  `import * as React from "react";\n` +
  `export const Page = () => <h1>${text}</h1>;\n`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, fn: () => boolean) => {
  const deadline = Date.now() + 5000;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`${what}: did not happen in 5 s`);
    await sleep(2);
  }
};

describe("two edits in quick succession", () => {
  let server: ViteDevServer;
  let fileEvents = 0;
  let browserMessages = 0;

  const render = async () => {
    const response = await fetch(
      `http://localhost:${server.config.server.port}/`,
      { headers: { accept: "text/x-component" } }
    );
    return response.text();
  };

  beforeAll(async () => {
    await rm(testDir, { recursive: true, force: true });
    await mkdir(join(testDir, "src/page"), { recursive: true });
    await writeFile(PAGE, pageShowing("start"));
    await writeFile(
      join(testDir, "src/page/props.ts"),
      `export const props = () => ({});\n`
    );
    await writeFile(
      join(testDir, "index.html"),
      `<!DOCTYPE html><html><head></head><body><div id="root"></div></body></html>`
    );
    await symlink(
      resolve(__dirname, "../../node_modules"),
      join(testDir, "node_modules"),
      "dir"
    );
    server = await createServer({
      configFile: false,
      mode: "test",
      root: testDir,
      cacheDir: ".vite-close-edits",
      plugins: [
        vitePluginReactServer({
          runner: mainLeg ? "main" : "isolated",
          moduleBase: "src",
          Page: () => "src/page/page.tsx",
          props: () => "src/page/props.ts",
          moduleBasePath: "",
          moduleBaseURL: "/",
          projectRoot: testDir,
        }),
      ],
      server: { port: mainLeg ? 4212 : 4211 },
    });
    server.watcher.on("change", (file) => {
      if (file.endsWith("page.tsx")) fileEvents++;
    });
    const send = server.ws.send.bind(server.ws) as (...a: unknown[]) => void;
    server.ws.send = ((...args: unknown[]) => {
      const payload = args[0] as { event?: string } | undefined;
      if (payload?.event === UPDATE_EVENT) browserMessages++;
      send(...args);
    }) as typeof server.ws.send;
    await server.listen();
    expect(await render()).toContain("start");
  }, 60000);

  afterAll(async () => {
    await server?.close();
    await rm(testDir, { recursive: true, force: true });
  });

  it.each([
    ["while the watcher still mutes the file", 10],
    ["right after the watcher listens again", 70],
  ])("announces the second edit made %s", async (_when, gap) => {
    // Clear of the previous case's edits.
    await sleep(300);
    const eventsBefore = fileEvents;
    await writeFile(PAGE, pageShowing(`first-${gap}`));
    await until("file event of the first edit", () => fileEvents > eventsBefore);
    await sleep(gap);

    const messagesBefore = browserMessages;
    await writeFile(PAGE, pageShowing(`second-${gap}`));
    await until(
      "update message to the browser for the second edit",
      () => browserMessages > messagesBefore
    );
    expect(await render()).toContain(`second-${gap}`);
  }, 30000);

  // Longer than the mute and the check that follows it.
  const settled = () => sleep(200);

  it("announces an ordinary save once", async () => {
    await settled();
    const events: number[] = [];
    for (let save = 0; save < 20; save++) {
      const before = fileEvents;
      await writeFile(PAGE, pageShowing(`save-${save}`));
      await settled();
      events.push(fileEvents - before);
    }
    expect(events).toEqual(events.map(() => 1));
  }, 30000);

  it("announces a save once its content is there", async () => {
    await settled();
    const before = fileEvents;
    // What writeFile does, with the gap between emptying and filling stretched.
    const handle = await open(PAGE, "w");
    await sleep(20);
    expect(fileEvents).toBe(before);
    await handle.writeFile(pageShowing("slow-save"));
    await handle.close();
    await settled();
    expect(fileEvents - before).toBe(1);
    expect(await render()).toContain("slow-save");
  }, 30000);
});

describe("a save reported without stats, as the macOS watcher does", () => {
  it("is announced once its content is there", async () => {
    const file = `${testDir}-no-stats.css`;
    const watcher = new EventEmitter() as ViteDevServer["watcher"];
    watchTrailingChanges({ watcher });
    let events = 0;
    watcher.on("change", () => events++);
    try {
      await writeFile(file, "");
      watcher.emit("change", file);
      expect(events).toBe(0);
      await writeFile(file, "a {}");
      await sleep(200);
      expect(events).toBe(1);
    } finally {
      await rm(file, { force: true });
    }
  });
});

describe("two edits in quick succession under a polling watcher", () => {
  it("announces each edit once", async () => {
    const root = `${testDir}-polling`;
    const file = join(root, "style.css");
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    await writeFile(file, "a {}");
    const server = await createServer({
      configFile: false,
      root,
      plugins: [{ name: "trailing-changes", configureServer: watchTrailingChanges }],
      server: {
        middlewareMode: true,
        ws: false,
        watch: { usePolling: true, interval: 300 },
      },
    });
    try {
      let events = 0;
      server.watcher.on("change", () => events++);
      server.watcher.add(file);
      await sleep(600);
      await writeFile(file, "a { color: red }");
      await until("event of the first edit", () => events === 1);
      await writeFile(file, "a { color: blue }");
      await until("event of the second edit", () => events === 2);
      // Two more polls see the second edit too.
      await sleep(700);
      expect(events).toBe(2);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});
