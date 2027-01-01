import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import {
  buildReadmeProject,
  createReadmeProject,
  freePort,
  readerEnv,
} from "./readme-project.js";

/**
 * The `clientEntry` option names the README example's own "use client" entry.
 * It then is a build input of its own: it must stay out of the webpack
 * consumer bundle, which would evaluate it where there is no document, and it
 * is what every document has to load to hydrate, index.html naming it or not.
 */

const browserAvailable = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

const CASES = [
  { transport: "webpack", htmlLoadsEntry: true },
  { transport: "webpack", htmlLoadsEntry: false },
  { transport: "esm", htmlLoadsEntry: true },
  { transport: "esm", htmlLoadsEntry: false },
] as const;

/** Serves dist/static as files on one port, and renders every page per request on the other. */
const serverSource = (transport: string) => `
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import * as bundle from "./dist/server-edge/render.js";
import { createEdgeRequestHandler } from "vite-plugin-react-server/edge";
${
  transport === "webpack"
    ? `import { renderFlightToHtml } from "./dist/server-edge/consumer.js";
const handler = createEdgeRequestHandler(bundle, { renderFlightToHtml });`
    : `const handler = createEdgeRequestHandler(bundle);`
}
const MIME = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".rsc": "text/x-component" };
const serve = (port, perRequest) =>
  new Promise((ready) => createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/favicon.ico") return void res.writeHead(204).end();
    const path = url.pathname.endsWith("/") ? url.pathname + "index.html" : url.pathname;
    let file = join("dist/static", path);
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
    const page = /\\.(html|rsc)$/.test(file);
    if (existsSync(file) && !(perRequest && page)) {
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
      return void res.end(readFileSync(file));
    }
    if (!perRequest) return void res.writeHead(404).end();
    const response = await handler(new Request(url, { headers: req.headers }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  }).listen(port, "127.0.0.1", ready));
await serve(Number(process.env.STATIC_PORT), false);
await serve(Number(process.env.EDGE_PORT), true);
console.log("ready");
`;

describe.each(CASES)(
  "clientEntry with transport $transport, index.html loads it: $htmlLoadsEntry",
  ({ transport, htmlLoadsEntry }) => {
    let projectDir: string;
    let status: number | null;
    let output: string;
    let server: ChildProcess | undefined;
    const origins = { prerendered: "", "per request": "" };

    beforeAll(async () => {
      projectDir = await createReadmeProject((path, body) => {
        if (path === "vite.config.ts") {
          return body.replace(
            `moduleBase: "src",`,
            `moduleBase: "src", transport: "${transport}", clientEntry: "src/client.tsx",`
          );
        }
        if (path === "index.html" && !htmlLoadsEntry) {
          return body.replace(/^.*<script.*\n/m, "");
        }
        return body;
      });
      ({ status, output } = await buildReadmeProject(projectDir));
      if (status !== 0) return;

      await writeFile(join(projectDir, "serve.mjs"), serverSource(transport));
      const staticPort = await freePort();
      const edgePort = await freePort();
      origins.prerendered = `http://127.0.0.1:${staticPort}`;
      origins["per request"] = `http://127.0.0.1:${edgePort}`;
      const proc = spawn(process.execPath, ["serve.mjs"], {
        cwd: projectDir,
        env: {
          ...readerEnv(),
          STATIC_PORT: String(staticPort),
          EDGE_PORT: String(edgePort),
        },
      });
      server = proc;
      await new Promise<void>((ready, fail) => {
        let log = "";
        const collect = (chunk: Buffer) => {
          log += chunk.toString();
          if (log.includes("ready")) ready();
        };
        proc.stdout.on("data", collect);
        proc.stderr.on("data", collect);
        proc.once("error", fail);
        proc.once("exit", (code) =>
          fail(new Error(`serve.mjs exited with ${code}:\n${log}`))
        );
      });
    }, 180_000);

    afterAll(async () => {
      server?.kill();
      if (projectDir) await rm(projectDir, { recursive: true, force: true });
    });

    it("builds", () => {
      expect(status, `vite build --app failed:\n${output}`).toBe(0);
      expect(output).not.toContain("will not hydrate");
    });

    it("records the entry for a host to bootstrap with", async () => {
      const manifest = JSON.parse(
        await readFile(
          join(projectDir, "dist/server-edge/host-manifest.json"),
          "utf8"
        )
      ) as { bootstrapModules: string[] };
      expect(manifest.bootstrapModules).toEqual([
        expect.stringMatching(/^\/assets\/client-[^/]+\.js$/),
      ]);
    });

    it.skipIf(!browserAvailable).each(["prerendered", "per request"] as const)(
      "the %s page hydrates without a console error",
      async (kind) => {
        expect(status, output).toBe(0);
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage();
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(String(error)));
          page.on("console", (message) => {
            if (message.type() === "error") errors.push(message.text());
          });
          await page.goto(`${origins[kind]}/`, { waitUntil: "networkidle" });
          expect(await page.textContent("h1")).toBe("Hello from the server");

          // Only a hydrated Link navigates without loading a new document,
          // which would drop this mark.
          await page.evaluate(() => {
            (window as { sameDocument?: boolean }).sameDocument = true;
          });
          await page.click('a[href="/about"]');
          await page.waitForFunction(
            () => document.querySelector("h1")?.textContent === "About"
          );
          expect(
            await page.evaluate(
              () => (window as { sameDocument?: boolean }).sameDocument
            )
          ).toBe(true);
          expect(errors).toEqual([]);
        } finally {
          await browser.close();
        }
      }
    );
  }
);
