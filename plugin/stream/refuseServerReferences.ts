/**
 * The resolution argument every action-body `decodeReply` gets: it refuses all
 * server references.
 *
 * A flight reply can name a server reference inside the arguments, and the
 * transport resolves it by itself, past the sealed gate that checked the
 * action id. esm `import()`s the path in the id when it starts with
 * `moduleBasePath`; the base is often `/` or empty, and `../` walks out of any
 * other, so a prefix is no allowlist. webpack looks the id up in a manifest.
 *
 * Both read this one value before they load anything (esm: `id.startsWith(base)`,
 * webpack: `manifest[id]`), and every read throws. The transport turns that
 * into a rejected decode (or, for a reference inside a promise argument, a
 * promise that rejects), so an action never receives such a function.
 */
export const refuseServerReferences: never = new Proxy(Object.freeze({}), {
  get() {
    throw new Error(
      "A server reference inside a server action's arguments is not supported. " +
        "Pass plain values, and choose the server function inside the action."
    );
  },
}) as never;
