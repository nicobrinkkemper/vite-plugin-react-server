import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createLogger, createServer, type ViteDevServer } from "vite";
import { vitePluginReactServer } from "vite-plugin-react-server";
import { testUserOptions, TEST_TRANSPORT } from "../test-config";
import { setupIndexHTML } from "../setup.js";
import { mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { resolve, join } from "node:path";
import { getCondition } from "../../plugin/config/getCondition.js";

/**
 * The dev shell takes its head from a render of the document for the / route.
 * When that route's props redirect or throw, the Html still has a head to
 * give, and nobody asked for the page: the shell render logs no error for it.
 * The head it gives without the page lasts for that one request.
 */

const HTML = `import React from "react";
import { Root as DefaultRoot } from "vite-plugin-react-server/components";
export const Html = ({ Root = DefaultRoot, cssFiles, pageProps, Page, as = "div" }: any) => (
  <html lang="en">
    <head><meta name="description" content="from-the-document" /></head>
    <body>
      <Root as={as} id="root" cssFiles={cssFiles} pageProps={pageProps} Page={Page} />
    </body>
  </html>
);`;

const HTML_NEEDS_PROPS = HTML.replace(
  `content="from-the-document"`,
  `content={pageProps.user.name}`
);

const HTML_TITLE_FROM_PROPS = HTML.replace(
  `<head>`,
  `<head><title>{pageProps.title}</title>`
);

const THROW_ONCE = `let calls = 0;
export const props = () => {
  if (++calls === 1) throw new Error("props failed");
  return { title: "Title After The Failure" };
};`;

const INDEX_TITLE = "<title>Test App</title>";

const REDIRECT = `import { redirect } from "vite-plugin-react-server/router";
export const props = () => { throw redirect("/login"); };`;

const THROW = `export const props = () => { throw new Error("props failed"); };`;

const cases = [
  {
    name: "props that resolve",
    port: 3160,
    props: `export const props = () => ({ title: "Title From The Page" });`,
    html: HTML,
    head: [`content="from-the-document"`, "<title>Title From The Page</title>"],
  },
  {
    name: "props that redirect",
    port: 3161,
    props: REDIRECT,
    html: HTML,
    head: [`content="from-the-document"`],
  },
  {
    name: "props that throw",
    port: 3162,
    props: THROW,
    html: HTML,
    head: [`content="from-the-document"`],
  },
  {
    name: "props that redirect, under an Html that needs them",
    port: 3163,
    props: REDIRECT,
    html: HTML_NEEDS_PROPS,
    head: [],
  },
  {
    name: "props that throw, under an Html that needs them",
    port: 3164,
    props: THROW,
    html: HTML_NEEDS_PROPS,
    head: [],
    warning: "props failed; Cannot read properties of undefined (reading 'name')",
  },
  {
    name: "props that redirect, under an Html that takes its title from them",
    port: 3165,
    props: REDIRECT,
    html: HTML_TITLE_FROM_PROPS,
    head: [`content="from-the-document"`, INDEX_TITLE],
  },
  {
    name: "props that throw, under an Html that takes its title from them",
    port: 3166,
    props: THROW,
    html: HTML_TITLE_FROM_PROPS,
    head: [`content="from-the-document"`, INDEX_TITLE],
  },
  {
    name: "props that throw on the first call only",
    port: 3167,
    props: THROW_ONCE,
    html: HTML_TITLE_FROM_PROPS,
    head: [
      `content="from-the-document"`,
      "<title>Title After The Failure</title>",
    ],
  },
];

// The head render runs in the dev rsc worker, and under the react-server
// condition there is none: index.html is served with its own head.
describe.skipIf(getCondition() === "react-server").each(cases)(
  `dev shell for $name (${TEST_TRANSPORT})`,
  ({ port, props, html, head, warning = "no head elements found" }) => {
    const testDir = resolve(
      __dirname,
      `../fixtures/dev-shell-failing-props-${port}.test`
    );
    const errors: string[] = [];
    const warnings: string[] = [];
    let server: ViteDevServer;

    beforeAll(async () => {
      await rm(testDir, { recursive: true, force: true });
      await setupIndexHTML(testDir);
      await mkdir(join(testDir, "src/page"), { recursive: true });
      await writeFile(
        join(testDir, "src/page/page.tsx"),
        `import React from "react";
export const Page = ({ title }: any) => <div><title>{title}</title>Page</div>;`
      );
      await writeFile(join(testDir, "src/page/props.ts"), props);
      await writeFile(join(testDir, "src/Html.tsx"), html);
      await symlink(
        resolve(__dirname, "../../node_modules"),
        join(testDir, "node_modules"),
        "dir"
      );

      const customLogger = createLogger("info");
      customLogger.error = (message) => void errors.push(message);
      customLogger.warn = (message) => void warnings.push(message);
      customLogger.warnOnce = customLogger.warn;
      server = await createServer({
        mode: "test",
        root: testDir,
        customLogger,
        cacheDir: join(process.cwd(), "node_modules", `.vite-test-${port}`),
        plugins: [
          vitePluginReactServer({
            ...testUserOptions,
            projectRoot: testDir,
            Page: () => `src/page/page.tsx`,
            props: () => `src/page/props.ts`,
            Html: "src/Html.tsx",
          }),
        ],
        server: { port, strictPort: true },
      });
      await server.listen();
    }, 60_000);

    afterAll(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        server?.close(),
        new Promise<void>((done) => {
          timer = setTimeout(done, 15_000);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      await rm(testDir, { recursive: true, force: true });
    }, 30_000);

    it("serves the head the document has and logs no error", async () => {
      // The first response may race the cold worker boot and be unmerged. An
      // Html without a head to give is done once the provider has warned.
      const settled = (body: string) =>
        head.length
          ? head.every((tag) => body.includes(tag))
          : warnings.some((w) => w.includes(warning));
      let body = "";
      const deadline = Date.now() + 20_000;
      do {
        const res = await fetch(`http://localhost:${port}${server.config.base}`);
        expect(res.status).toBe(200);
        body = await res.text();
        if (settled(body)) break;
        await new Promise((r) => setTimeout(r, 300));
      } while (Date.now() < deadline);

      for (const tag of head) expect(body).toContain(tag);
      expect(settled(body)).toBe(true);
      // An error is posted on another port than the payload it belongs to.
      await new Promise((r) => setTimeout(r, 200));
      expect(errors).toEqual([]);
    }, 40_000);
  }
);
