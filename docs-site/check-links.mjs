#!/usr/bin/env node
/**
 * Dead-link check, offline: every internal link and `#anchor` must lead
 * somewhere in both places the docs are read, because their anchors are made
 * by different code.
 *
 *   node docs-site/check-links.mjs                 the markdown, as GitHub renders it
 *   node docs-site/check-links.mjs --site <dir>    also the built site in <dir>
 *                                                  (BASE_URL as it was built with)
 *
 * A link to this repository on GitHub is checked against the checkout. Links
 * to other hosts are not checked.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { marked } from "marked";

const REPO_BLOB =
  /^https:\/\/github\.com\/nicobrinkkemper\/vite-plugin-react-server\/(?:blob|tree)\/main\/([^#?]*)[^#]*(#.*)?$/;
const EXTERNAL = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
const decodeEntities = (text) =>
  text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
    hex || dec
      ? String.fromCodePoint(parseInt(hex ?? dec, hex ? 16 : 10))
      : (ENTITIES[name] ?? all)
  );

const decodeUrl = (part) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/** GitHub's anchor for a heading text, before the -1, -2 of a repeated one. */
const githubSlug = (text) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replaceAll(" ", "-");

const plainText = (tokens) =>
  tokens
    .map((token) =>
      token.type === "html" || token.type === "image"
        ? ""
        : token.tokens
          ? plainText(token.tokens)
          : decodeEntities(token.text ?? "")
    )
    .join("");

/** Every value of the given attributes on the tags of an HTML string. */
const attributes = (html, names) =>
  [...html.matchAll(/<[a-z][^\s/>]*(?:[^>"']|"[^"]*"|'[^']*')*>/gi)].flatMap(
    ([tag]) =>
      [...tag.matchAll(/\s([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
        .filter(([, name]) => names.includes(name.toLowerCase()))
        .map(([, , double, single]) => decodeEntities(double ?? single))
  );

function readMarkdown(source) {
  const links = [];
  const anchors = new Set();
  marked.walkTokens(marked.lexer(source), (token) => {
    if (token.type === "link" || token.type === "image") {
      links.push(decodeEntities(token.href));
    } else if (token.type === "html") {
      links.push(...attributes(token.text, ["href", "src"]));
      for (const id of attributes(token.text, ["id", "name"])) anchors.add(id);
    } else if (token.type === "heading") {
      const slug = githubSlug(plainText(token.tokens));
      let anchor = slug;
      for (let n = 1; anchors.has(anchor); n++) anchor = `${slug}-${n}`;
      anchors.add(anchor);
    }
  });
  return { links, anchors };
}

/** The repository as GitHub shows it: `files` are its paths from `root`. */
function openRepo(root, files) {
  const known = new Set(files);
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) {
      known.add(dir);
    }
  }
  known.add(".");
  const parsed = new Map();
  const markdown = (file) => {
    if (!parsed.has(file)) {
      parsed.set(file, readMarkdown(readFileSync(join(root, file), "utf-8")));
    }
    return parsed.get(file);
  };
  /** Why a link to `path` is dead, or undefined when it is not. */
  const problem = (path, hash) => {
    const target = posix.normalize(path).replace(/(.)\/$/, "$1");
    if (!known.has(target)) return `no ${target} in the repository`;
    const anchor = decodeUrl((hash ?? "").slice(1));
    if (!anchor) return undefined;
    const readme = target === "." ? "README.md" : `${target}/README.md`;
    const page = known.has(readme) ? readme : target;
    if (!page.endsWith(".md")) {
      return /^L\d/.test(anchor)
        ? "a line number goes stale at the next edit; name the function instead"
        : `${page} has no headings`;
    }
    return markdown(page).anchors.has(anchor)
      ? undefined
      : `no heading #${anchor} in ${page}`;
  };
  return { files, markdown, problem };
}

/** Dead links in the repository's markdown, as `{ from, link, reason }`. */
export function checkMarkdown({ root, files }) {
  const repo = openRepo(root, files);
  return files
    .filter((file) => file.endsWith(".md"))
    .flatMap((from) =>
      repo.markdown(from).links.flatMap((link) => {
        const github = link.match(REPO_BLOB);
        if (!github && EXTERNAL.test(link)) return [];
        const [, path, hash] =
          github ?? link.match(/^([^#?]*)[^#]*(#.*)?$/s);
        const target = decodeUrl(path);
        const reason = repo.problem(
          github
            ? target || "."
            : target === ""
              ? from
              : target.startsWith("/")
                ? `.${target}`
                : posix.join(posix.dirname(from), target),
          hash
        );
        return reason ? [{ from, link, reason }] : [];
      })
    );
}

/** Dead links in the built site at `siteDir`, served under `base`. */
export function checkSite({ siteDir, base = "/", root, files }) {
  const repo = openRepo(root, files);
  const pages = new Map();
  const page = (file) => {
    if (!pages.has(file)) {
      // Script text holds the page's payload, whose strings look like tags.
      const html = readFileSync(join(siteDir, file), "utf-8").replace(
        /(<(script|style)\b[^>]*>)[\s\S]*?<\/\2>/gi,
        "$1"
      );
      pages.set(file, {
        links: attributes(html, ["href", "src"]),
        ids: new Set(attributes(html, ["id"])),
      });
    }
    return pages.get(file);
  };
  const isFile = (path) =>
    statSync(join(siteDir, path), { throwIfNoEntry: false })?.isFile();

  const problem = (from, link) => {
    const github = link.match(REPO_BLOB);
    if (github) return repo.problem(decodeUrl(github[1]) || ".", github[2]);
    const origin = "http://site.invalid";
    const url = new URL(link, `${origin}${base}${from.replace(/index\.html$/, "")}`);
    if (url.origin !== origin) return undefined;
    const path = decodeUrl(url.pathname);
    if (!`${path}/`.startsWith(base)) return `outside the site's base ${base}`;
    const relative = path.slice(base.length);
    const target = [relative, posix.join(relative, "index.html")].find(isFile);
    if (!target) return "no such page or file in the site";
    const anchor = decodeUrl(url.hash.slice(1));
    return !anchor || page(target).ids.has(anchor)
      ? undefined
      : `no id "${anchor}" in ${target}`;
  };

  const html = readdirSync(siteDir, { recursive: true })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".html"));
  if (html.length === 0) throw new Error(`no html in ${siteDir}: build the site first`);
  return html.flatMap((from) =>
    page(from).links.flatMap((link) => {
      const reason = problem(from, link);
      return reason ? [{ from, link, reason }] : [];
    })
  );
}

/** The files git has or would add: what a link on GitHub can lead to. */
export const repoFiles = (root) =>
  execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf-8", maxBuffer: 1 << 26 }
  )
    .split("\0")
    .filter((file) => file && existsSync(join(root, file)));

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const files = repoFiles(root);
  const flag = process.argv.indexOf("--site");
  const siteDir = flag === -1 ? undefined : process.argv[flag + 1];
  if (flag !== -1 && !siteDir) throw new Error("--site needs the built site's directory");
  const dead = [
    ...checkMarkdown({ root, files }),
    ...(siteDir
      ? checkSite({ siteDir, base: process.env.BASE_URL || "/", root, files })
      : []),
  ];
  for (const { from, link, reason } of dead) {
    console.error(`${from}: ${link}\n    ${reason}`);
  }
  console.log(
    `${dead.length} dead links in the markdown${siteDir ? " and the built site" : ""}`
  );
  process.exitCode = dead.length ? 1 : 0;
}
