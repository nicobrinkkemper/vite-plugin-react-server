import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * A harmless module no build ever emitted, plus the action bodies that name it
 * from inside the arguments. Evaluating the module, and calling its export,
 * each leave a marker FILE, so the check works across worker threads and
 * separately bundled copies of the transport.
 */
export type Planted = {
  /** Absolute path of the module. */
  path: string;
  /** Was the module evaluated? */
  imported: () => boolean;
  /** Was its export called? */
  called: () => boolean;
  /** The same module as a `data:` URL (no leading slash, no file). */
  dataUrl: string;
};

let count = 0;

/** A fresh module per call: Node caches an import by its URL. */
export async function plantModule(dir: string): Promise<Planted> {
  await mkdir(dir, { recursive: true });
  const name = `planted-${process.pid}-${Date.now()}-${count++}`;
  const path = join(dir, `${name}.mjs`);
  const importedMarker = join(dir, `${name}.imported`);
  const calledMarker = join(dir, `${name}.called`);
  const source =
    `import { writeFileSync } from "node:fs";` +
    `writeFileSync(${JSON.stringify(importedMarker)}, "");` +
    `export function mark(value) {` +
    ` writeFileSync(${JSON.stringify(calledMarker)}, String(value));` +
    ` return "marked"; }`;
  await writeFile(path, source);
  return {
    path,
    imported: () => existsSync(importedMarker),
    called: () => existsSync(calledMarker),
    dataUrl: `data:text/javascript,${encodeURIComponent(source)}`,
  };
}

/** An id that starts with `prefix` and still names a file outside of it. */
export const escapePrefix = (prefix: string, path: string) =>
  `${prefix}${"../".repeat(prefix.split("/").filter(Boolean).length)}${path.slice(1)}`;

function form(chunks: string[]): FormData {
  const body = new FormData();
  chunks.forEach((chunk, i) => body.set(String(i), chunk));
  return body;
}

/**
 * Every place a reply can carry a server reference (`$h`): the shapes React's
 * own `encodeReply` emits, and the ones only a hand-written body has.
 */
export const referenceBodies: Record<
  string,
  (id: string) => FormData | string
> = {
  "an argument": (id) => form([`["$h1"]`, JSON.stringify({ id, bound: null })]),
  "an argument with bound arguments": (id) =>
    form([
      `[{"valueOf":"$h1"}]`,
      JSON.stringify({ id, bound: "$@2" }),
      `["harmless"]`,
    ]),
  "a bound argument of a reference": (id) =>
    form([
      `["$h1"]`,
      JSON.stringify({ id: "/src/actions.server.ts#echo", bound: "$@2" }),
      `["$h3"]`,
      JSON.stringify({ id, bound: null }),
    ]),
  "a promise": (id) =>
    form([`["$@1"]`, `"$h2"`, JSON.stringify({ id, bound: null })]),
  "a Map": (id) =>
    form([`["$Q1"]`, `[["key","$h2"]]`, JSON.stringify({ id, bound: null })]),
  "an escaped marker": (id) =>
    form([`["\\u0024\\u00681"]`, JSON.stringify({ id, bound: null })]),
  "a plain-text body": (id) =>
    `[{"id":${JSON.stringify(id)},"bound":null},"$h0:0"]`,
};

/**
 * What a form posts before hydration, for React's `decodeAction`. The plugin
 * has no such entry, so these fields must stay inert.
 */
export const formActionBodies: Record<string, (id: string) => FormData> = {
  "an action id field": (id) => {
    const body = new FormData();
    body.set(`$ACTION_ID_${id}`, "");
    return body;
  },
  "a bound action field": (id) => {
    const body = new FormData();
    body.set("$ACTION_REF_1", "");
    body.set("$ACTION_1:0", JSON.stringify({ id, bound: "$@1" }));
    body.set("$ACTION_1:1", `["harmless"]`);
    return body;
  },
};

export const fileUrl = (path: string) => pathToFileURL(path).href;

/** Imports settle on later ticks, after the response may already be out. */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
