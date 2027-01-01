import type { HtmlTagDescriptor } from "vite";

/**
 * Head extraction straight from a FLIGHT payload — the dev-shell render needs
 * only the document's <head>. Reading it here means the shell render is served
 * by the existing dev rsc worker alone: no client React, no html worker in dev.
 *
 * Same whitelist and rationale as devShellHead.ts (title/meta/link/style;
 * scripts excluded). React prop names are mapped to their HTML attribute
 * form, since descriptors are serialized into the served index.html.
 *
 * The payload is complete by the time it is read, so what a server component
 * rendered is in it, as an outlined row that a reference ("$L8",
 * "$8:props:…") points at. The walk starts at the root row and follows those.
 * Inside the head it skips a client component and its children, since only the
 * client knows what it renders. A reference to a missing, failed or circular row
 * counts as nothing.
 *
 * The payload holds the / page as well, when it and its props load. React
 * hoists a <title> that a page renders into the head, so that one is used when
 * the head has none. A <title> without text is none: an Html that takes it from
 * the props renders it empty when they fail, and index.html has a better one.
 */

/** ["$", type, key, props, ...devFields] — dev payloads append owner/stack/
 *  validated entries, so an element tuple is AT LEAST 4 long, not exactly. */
type FlightElement = ["$", string, unknown, unknown, ...unknown[]];

type Props = Record<string, unknown>;

/** What a wire value stands for: references followed, escapes undone. */
type Resolve = (value: unknown) => unknown;

const HEAD_TAGS = new Set(["title", "meta", "link", "style"]);

const ATTR_NAME: Record<string, string> = {
  className: "class",
  charSet: "charset",
  httpEquiv: "http-equiv",
  htmlFor: "for",
};

/** Text and binary rows are `id:TAG<hex byte length>,<bytes>` with no newline
 *  after them; every other row ends at a newline. */
const LENGTH_PREFIXED = "TAOoUSsLlGgMmV";

/** "$8", "$L8" (lazy), "$@8" (promise), "$W8" (Set), "$i8" (iterator), each
 *  with an optional ":key:key" path into the row. */
const REFERENCE = /^\$[L@Wi]?([0-9a-f]+(?::.*)?)$/s;

/** A path addresses an element by the names it has once revived. */
const ELEMENT_FIELD: Record<string, string> = {
  type: "1",
  key: "2",
  props: "3",
};

function referenceOf(value: unknown): string | undefined {
  return typeof value === "string" ? REFERENCE.exec(value)?.[1] : undefined;
}

function isElement(node: unknown): node is FlightElement {
  return (
    Array.isArray(node) &&
    node.length >= 4 &&
    node[0] === "$" &&
    typeof node[1] === "string"
  );
}

function parseRows(payload: string | Uint8Array): Map<string, unknown> {
  const bytes = Buffer.from(payload as Uint8Array);
  const rows = new Map<string, unknown>();
  let pos = 0;
  while (pos < bytes.length) {
    const newline = bytes.indexOf("\n", pos);
    const lineEnd = newline < 0 ? bytes.length : newline;
    const [, id, tag, length] =
      /^([0-9a-f]*):(.)(?:([0-9a-f]+),)?/.exec(
        bytes.toString("latin1", pos, Math.min(lineEnd, pos + 64))
      ) ?? [];
    if (id === undefined) {
      pos = lineEnd + 1;
      continue;
    }
    const start = pos + id.length + 1;
    if (length !== undefined && LENGTH_PREFIXED.includes(tag)) {
      const dataStart = start + 1 + length.length + 1;
      pos = dataStart + parseInt(length, 16);
      if (tag === "T") {
        const text = bytes.toString("utf8", dataStart, pos);
        // A text row is raw, where a model string escapes its leading "$".
        rows.set(id, text.startsWith("$") ? `$${text}` : text);
      }
      continue;
    }
    pos = lineEnd + 1;
    if (id === "" || rows.has(id)) continue;
    try {
      rows.set(id, JSON.parse(bytes.toString("utf8", start, lineEnd)));
    } catch {
      // Not a model row: debug info, a client reference, an error, …
    }
  }
  return rows;
}

function createResolve(payload: string | Uint8Array): Resolve {
  const rows = parseRows(payload);
  const resolving = new Set<string>();

  const follow = (reference: string): unknown => {
    const [id, ...path] = reference.split(":");
    let value = resolve(rows.get(id));
    for (const key of path) {
      if (value == null || typeof value !== "object") return undefined;
      const field = isElement(value) ? ELEMENT_FIELD[key] ?? key : key;
      if (!Object.prototype.hasOwnProperty.call(value, field)) return undefined;
      value = resolve((value as Props)[field]);
    }
    return value;
  };

  const resolve: Resolve = (value) => {
    if (typeof value !== "string" || !value.startsWith("$")) return value;
    if (value.startsWith("$$")) return value.slice(1);
    if (value.startsWith("$S")) return Symbol.for(value.slice(2));
    const reference = referenceOf(value);
    if (reference === undefined || resolving.has(reference)) return undefined;
    resolving.add(reference);
    const target = follow(reference);
    resolving.delete(reference);
    return target;
  };

  return resolve;
}

/**
 * Depth-first over what a node renders, in source order. `visit` gets each
 * element and returns the children to go on with, or true to end the walk.
 */
function walk(
  resolve: Resolve,
  node: unknown,
  visit: (type: unknown, props: Props) => unknown,
  active = new Set<object>()
): boolean {
  if (referenceOf(node) !== undefined) {
    const target = resolve(node);
    // A string here is text, even when it looks like a reference.
    if (target == null || typeof target !== "object" || active.has(target)) {
      return false;
    }
    active.add(target);
    const ended = walk(resolve, target, visit, active);
    active.delete(target);
    return ended;
  }
  if (isElement(node)) {
    const props = resolve(node[3]);
    if (props == null || typeof props !== "object") return false;
    const next = visit(resolve(node[1]), props as Props);
    return next === true || walk(resolve, next, visit, active);
  }
  return (
    Array.isArray(node) &&
    node.some((child) => walk(resolve, child, visit, active))
  );
}

/** The text of a <title> or <style>: a string, or a list of them. */
function textOf(resolve: Resolve, children: unknown): string {
  const value = resolve(children);
  const parts =
    Array.isArray(value) && !isElement(value) ? value.map(resolve) : [value];
  return parts
    .filter((part) => typeof part === "string" || typeof part === "number")
    .join("");
}

function toDescriptor(
  resolve: Resolve,
  tag: string,
  props: Props
): HtmlTagDescriptor {
  const attrs: Record<string, string | boolean> = {};
  for (const [key, wire] of Object.entries(props)) {
    if (key === "children") continue;
    const value = resolve(wire);
    if (value === true) attrs[ATTR_NAME[key] ?? key] = true;
    else if (typeof value === "string" || typeof value === "number")
      attrs[ATTR_NAME[key] ?? key] = String(value);
  }
  const descriptor: HtmlTagDescriptor = { tag, attrs, injectTo: "head" };
  const children = textOf(resolve, props["children"]);
  if (children) descriptor.children = children;
  return descriptor;
}

/**
 * Parse a raw flight payload and return the document head's whitelisted
 * elements as transformIndexHtml descriptors. Returns [] when there is no
 * head to read — never throws on payload shape; a malformed row is skipped.
 */
export function extractHeadTagsFromFlight(
  payload: string | Uint8Array
): HtmlTagDescriptor[] {
  const resolve = createResolve(payload);
  let headChildren: unknown;
  const hasHead = walk(resolve, "$0", (type, props) => {
    if (typeof type !== "string" || type.toLowerCase() !== "head") {
      return props["children"];
    }
    headChildren = props["children"];
    return true;
  });
  if (!hasHead) return [];

  const tags: HtmlTagDescriptor[] = [];
  walk(resolve, headChildren, (type, props) => {
    // A symbol is a fragment, a Suspense boundary or another React wrapper.
    if (typeof type === "symbol") return props["children"];
    const tag = typeof type === "string" ? type.toLowerCase() : "";
    if (!HEAD_TAGS.has(tag)) return undefined;
    const descriptor = toDescriptor(resolve, tag, props);
    if (tag !== "title" || descriptor.children) tags.push(descriptor);
    return undefined;
  });

  if (!tags.some(({ tag }) => tag === "title")) {
    walk(resolve, "$0", (type, props) => {
      if (type === "title") {
        const title = toDescriptor(resolve, "title", props);
        if (!title.children) return undefined;
        tags.push(title);
        return true;
      }
      // An <svg> has a <title> of its own, and a client reference is undefined.
      return type === undefined || type === "svg" ? undefined : props["children"];
    });
  }
  return tags;
}
