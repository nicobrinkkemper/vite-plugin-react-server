import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import { vitePluginReactServer } from "vite-plugin-react-server";
import { testUserOptions, TEST_TRANSPORT } from "../test-config";
import { setupIndexHTML } from "../setup.js";
import { mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { resolve, join } from "node:path";
import { getCondition } from "../../plugin/config/getCondition.js";

/**
 * An Html whose head comes from nested components: the flight payload holds
 * those as references to outlined rows, and the served index.html must have
 * their tags like the ones written directly in <head>.
 */

let server: ViteDevServer;
const port = 3152;
const testDir = resolve(__dirname, "../fixtures/dev-shell-nested-head.test");

const files = {
  "src/page/page.tsx": `import React from "react";
export const Page = () => <div>Nested Head Test</div>;`,
  "src/page/props.ts": `export const props = () => ({ title: "Title From Props" });`,
  "src/Html.tsx": `import React from "react";
import { Root as DefaultRoot } from "vite-plugin-react-server/components";

const Social = ({ title }: { title: string }) => (
  <>
    <meta property="og:title" content={title} />
    <meta property="og:type" content="website" />
    <meta name="twitter:card" content="summary" />
  </>
);

const Favicons = () => (
  <>
    <link rel="icon" href="/favicon.ico" />
    <link rel="icon" sizes="64x64" href="/favicon-64.png" />
    <script src="/document-boot.js" />
  </>
);

const Title = ({ title }: { title: string }) => <title>{title}</title>;

const Published = async () => {
  await new Promise((r) => setTimeout(r, 20));
  return <meta name="published" content="2026-01-01" />;
};

export const Html = ({ Root = DefaultRoot, cssFiles, pageProps, Page, as = "div" }: any) => (
  <html lang="en">
    <head>
      <meta name="description" content="direct" />
      <Social title={pageProps.title} />
      <Title title={pageProps.title} />
      <Published />
      <Favicons />
      <meta name="last" content="direct" />
    </head>
    <body>
      <Root as={as} id="root" cssFiles={cssFiles} pageProps={pageProps} Page={Page} />
    </body>
  </html>
);`,
};

const EXPECTED = [
  `<meta name="description" content="direct">`,
  `<meta property="og:title" content="Title From Props">`,
  `<meta property="og:type" content="website">`,
  `<meta name="twitter:card" content="summary">`,
  `<title>Title From Props</title>`,
  `<meta name="published" content="2026-01-01">`,
  `<link rel="icon" href="/favicon.ico">`,
  `<link rel="icon" sizes="64x64" href="/favicon-64.png">`,
  `<meta name="last" content="direct">`,
];

describe(`dev shell head from nested components (${TEST_TRANSPORT})`, () => {
  beforeAll(async () => {
    await rm(testDir, { recursive: true, force: true });
    await setupIndexHTML(testDir);
    await mkdir(join(testDir, "src/page"), { recursive: true });
    for (const [file, code] of Object.entries(files)) {
      await writeFile(join(testDir, file), code);
    }
    await symlink(
      resolve(__dirname, "../../node_modules"),
      join(testDir, "node_modules"),
      "dir"
    );

    server = await createServer({
      mode: "test",
      root: testDir,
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

  const fetchShell = async () => {
    const res = await fetch(`http://localhost:${port}${server.config.base}`);
    expect(res.status).toBe(200);
    return res.text();
  };

  // The head-merge renders in the dev rsc worker. Under the react-server
  // condition there is none, and index.html is served with its own head.
  it.runIf(getCondition() === "react-server")(
    "serves the head of index.html under the react-server condition",
    async () => {
      const html = await fetchShell();
      expect(html).toContain("<title>Test App</title>");
      expect(html).not.toContain("og:title");
    }
  );

  it.runIf(getCondition() !== "react-server")(
    "serves each tag once, in source order",
    async () => {
      // The first response may race the cold worker boot and be unmerged.
      let html = await fetchShell();
      const deadline = Date.now() + 25_000;
      while (html.includes("Test App") || !html.includes(EXPECTED[0])) {
        if (Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 300));
        html = await fetchShell();
      }
      const head = html.slice(0, html.indexOf("</head>"));
      const found = head.match(
        /<title>.*?<\/title>|<(?:meta|link)\b(?![^>]*charset)[^>]*>/g
      );
      expect(found).toEqual(EXPECTED);
      expect(html).not.toContain("document-boot.js");
    },
    45_000
  );
});
