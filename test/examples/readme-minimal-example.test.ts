import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { cp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  buildReadmeProject,
  createReadmeProject,
  freePort,
  readerEnv,
  repoRoot,
} from "./readme-project.js";

/**
 * Builds the README's "Minimal example" exactly as a reader would (see
 * readme-project.ts), with `vite build --app`.
 *
 * The built project is then served by the hello-world example's
 * edge-server.mjs, copied in unchanged. The home page renders a "use client"
 * component, which the in-process render has to import from dist/client.
 */

describe("README minimal example", () => {
  let projectDir: string;
  let status: number | null;
  let output: string;
  let edgeServer: ChildProcess | undefined;
  let edgeOrigin: string;
  let edgeOutput = "";

  beforeAll(async () => {
    projectDir = await createReadmeProject();
    ({ status, output } = await buildReadmeProject(projectDir));
    if (status !== 0) return;

    await cp(
      join(repoRoot, "examples/hello-world/edge-server.mjs"),
      join(projectDir, "edge-server.mjs")
    );
    const port = await freePort();
    edgeOrigin = `http://127.0.0.1:${port}`;
    const server = spawn(process.execPath, ["edge-server.mjs"], {
      cwd: projectDir,
      env: { ...readerEnv(), PORT: String(port) },
    });
    edgeServer = server;
    await new Promise<void>((ready, fail) => {
      const collect = (chunk: Buffer) => {
        edgeOutput += chunk.toString();
        if (edgeOutput.includes("edge demo running")) ready();
      };
      server.stdout.on("data", collect);
      server.stderr.on("data", collect);
      server.once("error", fail);
      server.once("exit", (code) =>
        fail(new Error(`edge-server.mjs exited with ${code}:\n${edgeOutput}`))
      );
    });
  }, 180_000);

  afterAll(async () => {
    edgeServer?.kill();
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
  });

  it("builds without the reader configuring a JSX mode", () => {
    expect(output).not.toContain("React is not defined");
    expect(status, `vite build --app failed:\n${output}`).toBe(0);
  });

  it("prerenders both pages", async () => {
    const home = await readFile(
      join(projectDir, "dist/static/index.html"),
      "utf8"
    );
    expect(home).toContain("Hello from the server");
    const about = await readFile(
      join(projectDir, "dist/static/about/index.html"),
      "utf8"
    );
    expect(about).toContain("About");
  });

  it("server-renders the page with a client component through the edge server", async () => {
    const response = await fetch(`${edgeOrigin}/`);
    const html = await response.text();
    expect(response.status).toBe(200);
    // The server's own markup, not a client-render fallback: the heading and
    // the client component's links are in the response.
    expect(html).toContain("<h1>Hello from the server</h1>");
    expect(html).toContain('href="/about"');
    expect(html).not.toContain("Switched to client rendering");
    expect(edgeOutput).not.toContain("ERR_INVALID_FILE_URL_HOST");
    // The browser gets the client entry to hydrate with.
    expect(html).toMatch(/<script type="module" src="\/assets\/[^"]+\.js"/);
  });

  it("server-renders the page without a client component through the edge server", async () => {
    const html = await (await fetch(`${edgeOrigin}/about`)).text();
    expect(html).toContain("<h1>About</h1>");
  });
});
