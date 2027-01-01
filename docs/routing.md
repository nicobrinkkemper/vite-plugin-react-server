# Routing

vprs ships a file-based router: point it at a directory, and the file tree *is*
the URL tree. Dynamic params, per-segment loaders, nested layouts, prerendering,
and client-side navigation all come from that one convention.

It is opt-in. Without `routes`, the plugin does not own routing at all — see
[Bring your own](#bring-your-own) at the bottom.

## Turn it on

```ts
// vite.config.ts
vitePluginReactServer({
  runner: "isolated",
  moduleBase: "src",
  routes: { dir: "routes" },   // scans src/routes/**
})
```

That single field derives the page for every URL, each route's loader, the route
patterns, and the prerender worklist. There is nothing to register and no
codegen step.

## The convention

Under `routes.dir`, a directory's path **is** its URL. These filenames are
meaningful:

| file | role |
| --- | --- |
| `page.tsx` | the page rendered at this URL |
| `index.tsx` | alternate name for the page (`page.tsx` wins when both exist) |
| `props.ts` | this segment's **loader** — its return value is the page's props |
| `route.tsx` | a **layout** wrapping this segment's page and every descendant |
| `error.tsx` | a client **error boundary** for this segment and every descendant |
| `loading.tsx` | a **Suspense fallback** for this segment and every descendant |
| `head.ts` | this segment's **head/meta contribution**, merged root→leaf |

A directory named `$name` is a **dynamic param**. A directory named just `$` is a
**catch-all**. A directory named `(group)` is **pathless**: it organizes files
(and can hold a shared `route.tsx` / `error.tsx`) without adding a URL segment —
two pages collapsing onto one URL is a scan-time error, not a silent override.

`index.tsx` is matched as jsx/tsx only, deliberately: `index.ts` is the
conventional barrel filename, and a re-export barrel inside the routes tree must
never become a route.

The tree is scanned when the config resolves, and the dev server follows it
while it runs. Adding or removing a server route file (`head.ts`, `props.ts`,
a server `route.tsx`, `loading.tsx`) under an existing route rescans in place:
the open page refetches and updates without a reload, so client state survives.
A `"use client"` route file (an `error.tsx`, say) rescans the same way, but the
module itself follows Vite's normal client HMR: without a Fast Refresh plugin
that is a full reload, as when editing any client component. Adding or removing
a page (a route appearing or disappearing), or the whole routes directory,
restarts the dev server, because the route list is part of the resolved config.
Editing any of these files reloads through HMR as usual.

```
src/routes/
├── route.tsx              layout for every page
├── props.ts               loader for /
├── page.tsx               /
└── greet/
    ├── route.tsx          layout for /greet/*  (nests inside the root layout)
    ├── props.ts           loader for the /greet segment
    └── $name/
        ├── props.ts       loader for /greet/$name
        └── page.tsx       /greet/ada, /greet/grace, /greet/anyone
```

## Params reach the loader

A loader is `props(url, { params, request })`. Params are threaded in for you and
typed from the pattern:

```ts
// src/routes/greet/$name/props.ts
export const props = (_url: string, { params }: { params: { name: string } }) => ({
  name: params.name,
});
```

The page then receives that return value as its props. In a client component,
read them with `useParams()`.

### `.html` in a param value: `stripHtmlSuffix`

Before matching, the router drops the query, the transport suffix
(`.rsc`/`build.rscOutputPath`), a trailing slash — and, by default, a trailing
`.html`, so an SSG-served prerender like `/profile/42.html` resolves
`{ id: "42" }`. When `.html` is *content* rather than transport — a catch-all
like `/docs/$` whose splat values legitimately end in `.html` — opt out once at
the router level:

```ts
routes: { dir: "routes" },
stripHtmlSuffix: false,   // /docs/intro.html → { _splat: "intro.html" }
```

The choice applies everywhere params are derived — request-time loaders,
layout loaders, dev, the worker path, and the baked edge bundle. `withParams`
takes the same choice as an options argument:
`withParams("/docs/$", loader, { stripHtmlSuffix: false })`.

## Layouts nest, and each has its own loader

A `route.tsx` exports `Layout`. It wraps its segment's page *and* everything
below it, and it is fed by **its own** `props.ts` — not the page's.

```tsx
// src/routes/greet/route.tsx
export const Layout = ({ section, children }: { section?: string; children?: React.ReactNode }) => (
  <section>
    <p>{section}</p>
    {children}
  </section>
);
```

So `/greet/ada` composes as **root layout › greet layout › page**, each layer
with its own props. That is the whole nesting model.

Within one segment the wrap order is `Layout → ErrorBoundary →
Suspense(Loading) → children` — a segment's boundary catches its children, not
its own layout. None of these files requires the others; a segment can
contribute just a `loading.tsx` or just a `head.ts`.

## Error and loading boundaries

`error.tsx` is a `"use client"` module exporting the boundary. Wrap a fallback
with `createErrorBoundary` and it catches render errors in the segment's
subtree — including errors a server component threw into the flight stream:

```tsx
// src/routes/error.tsx
"use client";
import { createErrorBoundary } from "vite-plugin-react-server/router/client";

export const ErrorBoundary = createErrorBoundary(({ error, reset }) => (
  <div role="alert">
    <p>{error.message}</p>
    <button onClick={reset}>Retry</button>
  </div>
));
```

`loading.tsx` exports `Loading` — the Suspense fallback shown while a nested
loader streams:

```tsx
// src/routes/greet/$name/loading.tsx
export const Loading = () => <p>Loading greeting…</p>;
```

## Per-route head and meta

`head.ts` is the document `<title>` and meta. The `<title>` in `index.html`
is the dev tab only and is not copied here.

`head.ts` exports `head`: a static object, or a function receiving
`{ url, params, data }` where `data` is the segment's resolved loader result.
Contributions merge root→leaf. The deepest `title` and `lang` win, and a meta
entry keyed by `name`/`property` overrides an ancestor's same-key entry:

```ts
// src/routes/head.ts
export const head = {
  title: "My site",
  lang: "en",
  meta: [{ name: "description", content: "…" }],
};

// src/routes/nl/head.ts
export const head = { lang: "nl" };

// src/routes/greet/$name/head.ts
import type { RouteHeadExport } from "vite-plugin-react-server/router";
export const head: RouteHeadExport = ({ data }) => ({
  title: `Greeting ${data.name}`,
});
```

The merged contribution is delivered per surface: document renders (static
prerender, the edge document) emit real `<title>`/`<meta>`/`<link>` tags into
the page `<head>` for crawlers, while the hydration/navigation flight carries
the same data inertly and the client router applies `title` and keyed `meta`
after hydration and on every navigation. (Raw head tags deliberately don't
ride the flight: React re-inserts instead of adopting them when hydration
suspends on a client component, duplicating tags and throwing hydration
error #418.) `links` and unkeyed meta are document-only.

`lang` sets `<html lang>`: the built-in `Html` renders it (`"en"` when no
segment sets one), and on navigation the client router updates
`document.documentElement.lang`. A route without `lang` goes back to the
language the document shell renders, the same one a fresh load of that route
shows.

The charset is not configurable. Every document is UTF-8 (React streams UTF-8,
and a page declared as anything else fails hydration), so a `charSet` meta in
`head.ts` is dropped with a warning.

## Redirect and notFound from a loader

A loader ends the render early by throwing:

```ts
// src/routes/old/props.ts
import { redirect } from "vite-plugin-react-server/router";
export const props = () => redirect("/new-home");        // 302 by default

// or, for a gated route:
import { notFound } from "vite-plugin-react-server/router";
export const props = (_url, { request }) => {
  if (!isAuthorized(request)) throw notFound();
  return loadSecrets();
};
```

Per-request renders (dev, Node, edge) answer with the 3xx or a 404; client
navigation follows the redirect transparently and the router fixes the address
bar. The static prerender can't answer a redirect, so it **skips the page with
a warning** — don't enumerate redirecting routes in `staticPaths`.

The target is a route, like a `Link`'s `to`: write it without the deploy base.
The server adds Vite's `base` to every target that starts with a slash, so under
`base: "/app/"` `redirect("/new-home")` goes to `/app/new-home`, and
`redirect("/app/new-home")` to the route `/app/new-home`, at
`/app/app/new-home`. An absolute url (`https://…`) is sent as it is.

## Static, dynamic, or both

A route with a `$` param can't be enumerated, so say which instances to
prerender:

```ts
routes: {
  dir: "routes",
  staticPaths: {
    "/greet/$name": () => [{ name: "ada" }, { name: "grace" }],
  },
}
```

`/greet/ada` and `/greet/grace` are prerendered into the static build. Any *other*
name still renders live per request on a server or at the edge — the same route,
resolved at request time. You choose per route; you don't choose per app. An app
that renders any route per request sets `transport: "webpack"` for production:
see [Transport](./configuration.md#transport).

## Client-side navigation

One line wires the router, hydration and HMR:

```tsx
// src/client.tsx
"use client";
import { startClient } from "vite-plugin-react-server/router/client";

startClient({ patterns: ["/", "/greet/$name"] });
```

`patterns` is what lets `useParams()` resolve for the current URL. Two more
options matter for deploys:

- `moduleBaseURL`: the path the site is served under. Pass
  `import.meta.env.BASE_URL` (Vite's `base`) when that is a subpath.
- `publicOrigin`: prepended to flight fetches. It defaults to
  `import.meta.env.PUBLIC_ORIGIN`, set from `VITE_PUBLIC_ORIGIN` or the
  `publicOrigin` plugin option, and that defaults to `""`: the page's own
  origin.

`wrap` puts client-side providers around the page. The server never renders
them, so over a prerendered page a wrapper must add no markup, no sibling of
the page, and no `useId` of its own.

`startClient` expects your `Html` to have this shape: `<html>` with exactly two
children, `<head>` first and `<body>` second, and the `#root` element as the
only child of `<body>`. The built-in `Html` has it.

```tsx
<html>
  <head>{/* anything */}</head>
  <body>
    <Root as="div" id="root" cssFiles={cssFiles} Page={Page} pageProps={pageProps} />
  </body>
</html>
```

React numbers `useId` by a component's position among siblings, counted from
the top of the document, and `startClient` hydrates only `#root`. With another
shape (a second element in `<body>`, no `<head>`) the page still hydrates, but
its ids differ from the ones in the server's HTML, and a component that finds
its element by id, such as a menu or a tooltip, finds nothing. A script or
link can go in `<head>`. An app that must keep another shape can mount with
[`hydrateOrRender`](./api-reference.md#hydrating-without-the-router) instead.

Then navigate with `Link`, which intercepts internal clicks and fetches the next
route's flight instead of reloading the page:

```tsx
"use client";
import { Link } from "vite-plugin-react-server/router/client";

export function Nav() {
  return (
    <nav>
      <Link to="/">Home</Link>
      <Link to="/greet/ada">Ada</Link>
    </nav>
  );
}
```

`to` is always the route, never the document path. On a site served under a
subpath, write `to="/greet/ada"` and the rendered `href`, the history entry
and the flight fetch all get the base, in the prerendered document as well as
after hydration. A `to` that already contains the base gets it a second time.

Navigation is resolve-then-set: the old view stays on screen while the target
route's flight loads. During that window the clicked `Link` announces the
transition — it carries `data-pending` and `aria-busy`, so pending UI is a CSS
rule, not a render prop:

```css
a[data-pending] { opacity: 0.6; }
/* or read the whole page as stale while anything is pending: */
body:has(a[data-pending]) main { opacity: 0.6; }
```

The same window is available programmatically as `useNavigation()`, which
returns `{ pending, to }` — `to` names the in-flight destination while
`pending` is true, and is `null` otherwise. (`useOptionalNavigation()` is the
non-throwing form for components that also render outside a provider, the way
`Link` does.) If the target's flight cannot be fetched — a network failure, or
a static host with no such route — the router falls back to a full document
load, so the server's real response replaces the stale view instead of the
navigation hanging.

Also exported from `vite-plugin-react-server/router/client`: `useParams`,
`useLocation`, `useRouter`, `useNavigation`, `useOptionalNavigation`,
`useOptionalRouter`, `RouterProvider`, `createFlightCache`, and `createRouter`
if you want to assemble it yourself instead of using `startClient`.

## Typed routes (optional)

Augment `Register` with your route union to get autocomplete and checking on
`Link`'s `to` — the TanStack-style pattern, no codegen:

```ts
declare module "vite-plugin-react-server/router/client" {
  interface Register {
    routes: "/" | "/greet/$name";
  }
}
```

Concrete paths like `/greet/alice` still type-check; the *patterns* are what
autocomplete. Skip this and route paths are plain `string`.

## Bring your own

The router is a knob, not a requirement. Drop `routes` and map URLs to files
yourself:

```ts
Page: (url) => `src/pages${url}page.tsx`,
```

…and use React Router, TanStack Router, or nothing at all. The plugin renders
whatever page you point it at.

## See also

- [`examples/router`](../examples/router) — the source every snippet above is taken from
- [Edge / Single-Isolate](./edge.md) — serving dynamic routes from one `fetch` handler
