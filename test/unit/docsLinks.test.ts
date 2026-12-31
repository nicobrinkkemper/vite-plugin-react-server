import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkMarkdown,
  checkSite,
  repoFiles,
  // @ts-expect-error a plain script, without types
} from "../../docs-site/check-links.mjs";

type Dead = { from: string; link: string; reason: string };

const dirs: string[] = [];
const write = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "vprs-docs-links-"));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return { root, files: Object.keys(files) };
};
const linksOf = (dead: Dead[]) => dead.map(({ from, link }) => `${from} ${link}`);

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

const GITHUB = "https://github.com/nicobrinkkemper/vite-plugin-react-server";

describe("links in the markdown, as GitHub renders it", () => {
  it("has no dead one in this repository", () => {
    const root = resolve(__dirname, "../..");
    expect(checkMarkdown({ root, files: repoFiles(root) })).toEqual([]);
  });

  const docs = {
    "docs/a.md":
      "# A `b_c` & [d](./b.md)\n\n## Options\n\n## Options\n\n```md\n## Fenced\n```\n",
    "docs/b.md": '# B\n\n<a id="by-hand"></a>\n',
    "examples/x/README.md": "# X\n",
    "examples/x/server.mjs": "",
  };

  it("accepts live links and anchors", () => {
    const repo = write({
      ...docs,
      "README.md": [
        "# Read me",
        "[same page](#read-me) [slug](docs/a.md#a-b_c--d)",
        "[first](docs/a.md#options) [repeated](./docs/a.md#options-1)",
        "[html id](docs/b.md#by-hand) [directory](examples/x#x) [ref]",
        `[github](${GITHUB}/blob/main/docs/b.md#b) [other](https://example.com/#x)`,
        "`[code](./gone.md)`",
        "",
        "[ref]: examples/x/server.mjs",
      ].join("\n"),
    });
    expect(checkMarkdown(repo)).toEqual([]);
  });

  it.each([
    ["a missing file", "README.md", "docs/gone.md"],
    ["a missing file on GitHub", "README.md", `${GITHUB}/blob/main/gone.ts`],
    ["an anchor on the same page", "docs/b.md", "#gone"],
    ["an anchor from README into docs", "README.md", "docs/a.md#gone"],
    ["an anchor from an example", "examples/x/README.md", "../../docs/a.md#gone"],
    ["a repeat that is not there", "docs/b.md", "./a.md#options-2"],
    ["a heading inside a code block", "docs/b.md", "./a.md#fenced"],
    ["a line number", "docs/b.md", "../examples/x/server.mjs#L1"],
  ])("reports %s", (_, from, link) => {
    const before: Record<string, string> = { "README.md": "# Read me\n", ...docs };
    const repo = write({ ...before, [from]: `${before[from]}\n[bad](${link})\n` });
    expect(linksOf(checkMarkdown(repo))).toEqual([`${from} ${link}`]);
  });
});

describe("links in the built site", () => {
  const check = (link: string) => {
    const { root: siteDir } = write({
      "index.html": '<h1 id="home">Home</h1>',
      "assets/a.css": "",
      "docs/a/index.html": `<h1 id="a">A</h1><a class="x" href="${link}">x</a><script>"<a href='/gone'>"</script>`,
    });
    const repo = write({ "plugin/a.ts": "" });
    return linksOf(checkSite({ siteDir, base: "/base/", ...repo }));
  };

  it.each([
    "#a",
    "/base/#home",
    "/base/docs/a/#a",
    "/base/docs/a",
    "../../assets/a.css",
    `${GITHUB}/blob/main/plugin/a.ts`,
    "https://example.com/gone",
  ])("accepts %s", (link) => {
    expect(check(link)).toEqual([]);
  });

  it.each([
    ["a missing page", "/base/gone/"],
    ["a link out of the base", "/docs/a/"],
    ["a relative link to a source file", "../../plugin/a.ts"],
    ["an anchor on the same page", "#gone"],
    ["an anchor on another page", "/base/#gone"],
    ["a file GitHub does not have", `${GITHUB}/blob/main/plugin/gone.ts`],
  ])("reports %s", (_, link) => {
    expect(check(link)).toEqual([`docs/a/index.html ${link}`]);
  });
});
