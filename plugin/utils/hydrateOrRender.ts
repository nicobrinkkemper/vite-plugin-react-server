// Namespace import: this module is also loaded under react-server.
import * as React from "react";
import type { ReactNode } from "react";

export interface HydrateOrRenderOptions {
  /**
   * Called when `getInitialNode()` rejects (e.g. the initial RSC payload fails
   * to load). The default logs and leaves the prerendered static HTML in place,
   * so in-site links fall back to ordinary full-page navigation rather than the
   * page mounting a blank or broken tree. Provide your own to customize the
   * fallback.
   */
  onError?: (error: unknown) => void;
  /**
   * Default `true`: `<html>` has exactly two children, `<head>` and `<body>`,
   * and that pair is repeated above your node. Keep it when only the inside of
   * `<body>` differs. Pass `false` when your shell lacks the pair; your node
   * then repeats every sibling on the way to `root`, one fragment per level.
   */
  headBodyFork?: boolean;
}

/**
 * #418-safe client mount for vprs apps.
 *
 * The prerendered / SSR'd shell is already sitting in `root` as static HTML. To
 * hydrate it in place without tripping React #418, the initial tree must be
 * FULLY RESOLVED before the first render — no pending thenable, no client-only
 * `<Suspense>` the server never rendered (either mismatches the prerendered
 * markup). This helper encodes that contract: it resolves `getInitialNode()` to
 * a concrete `ReactNode`, then mounts synchronously — `hydrateRoot` when the
 * shell is prerendered, `createRoot().render` when `root` is an empty client
 * shell.
 *
 * React numbers `useId` by the siblings above a component, counted from the top
 * of the document, while hydration starts at `root`. So this expects the shell
 * the built-in `Html` renders: `<html>` with exactly two children, `<head>`
 * first and `<body>` second, and `root` as the only child of `<body>`. It
 * repeats that fork above your node; do not add it yourself. With another shape
 * the page still hydrates, but its ids differ from the server's unless you add
 * the siblings yourself, `null` for each one. A shell with the head/body pair
 * keeps the default and adds only the siblings inside `<body>`; one without it
 * passes `headBodyFork: false` and adds all of them. Siblings nest per level,
 * one fragment for each element that has more than one child:
 * `<>{null}<>{node}{null}</></>`, not `<>{null}{node}{null}</>`. Anything your
 * node puts around the payload must add no sibling and no `useId` of its own,
 * since the server did not render it. An empty `root` is rendered on the client and
 * has no server ids to match.
 *
 * `react-dom/client` is imported lazily (in parallel with resolving the node) so
 * this module stays import-safe under the `react-server` condition — a static
 * import would drag `react-dom/client` into a server graph — matching the rest
 * of the `/utils` barrel.
 *
 * @example
 * import { createReactFetcher, hydrateOrRender } from "vite-plugin-react-server/utils";
 *
 * const root = document.getElementById("root");
 * if (root) {
 *   // Resolve the flight payload first, wrap it in your app shell, then mount.
 *   hydrateOrRender(root, async () => (
 *     <App initialNode={await createReactFetcher()} />
 *   ));
 * }
 *
 * @example
 * // <html><head /><body><div id="root" /><footer /></body></html>: the pair is
 * // there, so only the footer is added.
 * hydrateOrRender(root, async () => <>{await createReactFetcher()}{null}</>);
 *
 * @example
 * // <html><body><div id="root" /><footer /></body></html>: no <head>, and a
 * // footer after #root.
 * hydrateOrRender(
 *   root,
 *   async () => <>{await createReactFetcher()}{null}</>,
 *   { headBodyFork: false }
 * );
 */
export function hydrateOrRender(
  root: Element,
  getInitialNode: () => ReactNode | PromiseLike<ReactNode>,
  options: HydrateOrRenderOptions = {}
): void {
  // A document being NAVIGATED AWAY FROM (a reload interrupting a reload, a
  // link clicked mid-load) has its in-flight module imports and fetches
  // aborted by the browser — those rejections land here, but they describe a
  // document that is already being discarded, not a hydration failure on the
  // page the user ends up on (which loads fine). Track departure via
  // `pagehide` and say so plainly instead of raising an error; the browser's
  // own "Loading failed for the module…" reports are not ours to suppress.
  // Registered lazily so this module stays import-safe outside the browser.
  let departing = false;
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", () => (departing = true), {
      once: true,
    });
  }
  const onError =
    options.onError ??
    ((error: unknown) => {
      if (departing) {
        console.info(
          "[vprs] hydrateOrRender: load aborted — the page was reloaded or " +
            "navigated away before hydration finished"
        );
        return;
      }
      console.error(
        "[vprs] hydrateOrRender: could not load the initial payload — leaving " +
          "the server-rendered HTML as-is (no hydration; links fall back to " +
          "full-page navigation)",
        error
      );
    });

  // Resolve the node and import react-dom/client concurrently; mount only once
  // BOTH are ready. Promise.all consumes both, so a rejection on either path
  // routes to onError without leaving a dangling unhandled rejection.
  Promise.all([
    Promise.resolve().then(getInitialNode),
    import("react-dom/client"),
  ])
    .then(([initialNode, mod]) => {
      // react-dom/client's default (browser) build is CJS. A production bundle
      // re-exports createRoot/hydrateRoot at the namespace top level, but Vite's
      // dev server serves the raw CJS module — a dynamic `import()` then lands
      // the exports on `.default`, where a static `import {}` would have been
      // rewritten by Vite's named-export interop. (This helper must stay a
      // dynamic import to remain load-safe under the react-server condition.)
      // Read the top level first (build), fall back to `.default` (dev).
      type ClientApi = Pick<typeof mod, "createRoot" | "hydrateRoot">;
      const client = mod as unknown as ClientApi & { default?: ClientApi };
      const createRoot = client.createRoot ?? client.default?.createRoot;
      const hydrateRoot = client.hydrateRoot ?? client.default?.hydrateRoot;
      if (!createRoot || !hydrateRoot) {
        throw new Error(
          "[vprs] react-dom/client did not expose createRoot/hydrateRoot " +
            "(neither at the module top level nor on `.default`)"
        );
      }
      // hasChildNodes(): a prerendered/SSR'd shell already holds the server
      // markup, so hydrate it; an empty client-only shell gets a fresh render.
      if (root.hasChildNodes()) {
        // null stands in for <head>, so useId counts the server's fork.
        hydrateRoot(
          root,
          options.headBodyFork === false
            ? initialNode
            : React.createElement(React.Fragment, null, null, initialNode)
        );
      } else {
        createRoot(root).render(initialNode);
      }
    })
    .catch(onError);
}
