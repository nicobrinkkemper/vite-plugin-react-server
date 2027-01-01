import { describe, it, expect, vi, afterEach } from "vitest";
import { createEdgeRenderHook } from "../../plugin/edge/createEdgeRequestHandler.js";
import type { EdgeBundleExports } from "../../plugin/edge/createEdgeRequestHandler.types.js";
import { redirect } from "../../plugin/router/loaderSignals.js";
import {
  flightRedirectLocation,
  redirectLocation,
  routeFromFlightUrl,
} from "../../plugin/utils/outcomeHeader.js";

// A redirect target is a URL, not a path: the flight file goes on the
// pathname and the query string stays a query string, on the way out (the
// server's Location) and on the way back (the route the client restores).

vi.mock("../../plugin/utils/flightClient.browser.js", () => ({
  loadBrowserFlightClient: async () => ({
    encodeReply: async () => "[]",
    createFromFetch: async () => "target page",
  }),
}));

const { createCallServer } = await import(
  "../../plugin/utils/createCallServer.js"
);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("flightRedirectLocation", () => {
  it.each([
    ["/", "/index.rsc"],
    ["/next", "/next/index.rsc"],
    ["/next/", "/next/index.rsc"],
    ["/search?q=hello", "/search/index.rsc?q=hello"],
    ["/search/?q=hello&page=2", "/search/index.rsc?q=hello&page=2"],
    ["/?q=hello", "/index.rsc?q=hello"],
    ["/docs#install", "/docs/index.rsc#install"],
    ["/search?q=a/b#top", "/search/index.rsc?q=a/b#top"],
  ])("%s -> %s", (to, location) => {
    expect(flightRedirectLocation(to)).toBe(location);
  });

  it("uses the configured flight file", () => {
    expect(flightRedirectLocation("/search?q=hello", "page.rsc")).toBe(
      "/search/page.rsc?q=hello"
    );
  });
});

describe("redirect locations under a base", () => {
  it.each([
    ["/", "/app/", "/app/payload.rsc"],
    ["/next/", "/app/", "/app/next/payload.rsc"],
    ["/?q=hello", "/app/", "/app/payload.rsc?q=hello"],
    // A route named like the base is a route, not an already based path.
    ["/app/x", "/app/", "/app/app/x/payload.rsc"],
    ["/next", "/app", "/app/next/payload.rsc"],
    // Only the path of an absolute base serves routes.
    ["/next", "https://cdn.example/app/", "/app/next/payload.rsc"],
    ["/next", "/", "/next/payload.rsc"],
    ["https://other.example/next?q=1", "/app/", "https://other.example/next/payload.rsc?q=1"],
  ])("the flight of %s under %s is %s", (to, base, location) => {
    expect(flightRedirectLocation(to, "payload.rsc", base)).toBe(location);
  });

  it.each([
    ["/next?q=1", "/app/", "/app/next?q=1"],
    ["/app/x", "/app/", "/app/app/x"],
    ["/next", "/", "/next"],
    ["/next", undefined, "/next"],
    ["https://other.example/next", "/app/", "https://other.example/next"],
    ["//other.example/next", "/app/", "//other.example/next"],
  ])("the document of %s under %s is %s", (to, base, location) => {
    expect(redirectLocation(to, base)).toBe(location);
  });
});

describe("a loader redirect on the edge flight path", () => {
  const redirecting = (baked: Partial<EdgeBundleExports>) =>
    createEdgeRenderHook({
      renderRouteToDocument: async () => redirect("/app/x"),
      ...baked,
    } as unknown as EdgeBundleExports);

  it("goes under the base and to the flight file the bundle was built with", async () => {
    const render = redirecting({
      routeBase: "/app/",
      rscOutputPath: "payload.rsc",
    });
    const response = await render(
      "/old/payload.rsc",
      new Request("http://localhost/old/payload.rsc")
    );
    expect(response?.headers.get("location")).toBe("/app/app/x/payload.rsc");
  });

  it("stays app-relative for a bundle that names no base", async () => {
    const response = await redirecting({})(
      "/old/index.rsc",
      new Request("http://localhost/old/index.rsc")
    );
    expect(response?.headers.get("location")).toBe("/app/x/index.rsc");
  });

  it("keeps the query string behind the flight file", async () => {
    const bundle = {
      renderRouteToDocument: async () => redirect("/search?q=hello"),
    } as unknown as EdgeBundleExports;
    const render = createEdgeRenderHook(bundle);

    const response = await render(
      "/old/index.rsc",
      new Request("http://localhost/old/index.rsc")
    );

    expect(response?.status).toBe(302);
    expect(response?.headers.get("location")).toBe("/search/index.rsc?q=hello");
  });
});

describe("routeFromFlightUrl", () => {
  it("restores the search string with the pathname", () => {
    expect(
      routeFromFlightUrl("http://localhost/search/index.rsc?q=hello")
    ).toBe("/search?q=hello");
    expect(routeFromFlightUrl("http://localhost/index.rsc?q=hello")).toBe(
      "/?q=hello"
    );
    expect(routeFromFlightUrl("http://localhost/next/index.rsc")).toBe("/next");
  });

  it("takes off the configured flight file, and only that", () => {
    const url = "http://localhost/next/payload.rsc?q=1";
    expect(routeFromFlightUrl(url, undefined, "payload.rsc")).toBe("/next?q=1");
    expect(routeFromFlightUrl(url)).toBe("/next/payload.rsc?q=1");
  });

  it("maps the document pathname before reading the route", () => {
    const stripBase = (pathname: string) => pathname.slice("/app".length);
    expect(
      routeFromFlightUrl("http://localhost/app/index.rsc?q=hello", stripBase)
    ).toBe("/?q=hello");
  });
});

describe("callServer following an action redirect", () => {
  // No hooks: the browser loads the document at the address it was sent to.
  it.each([
    ["/", "/search/index.rsc?q=hello", "/search?q=hello"],
    ["/app/", "/app/search/index.rsc?q=hello", "/app/search?q=hello"],
    ["/app/", "/app/app/x/index.rsc", "/app/app/x"],
    // "/app" alone is outside the base, so the root keeps its slash.
    ["/app/", "/app/index.rsc?q=hello", "/app/?q=hello"],
    ["/app/", "/app/index.rsc", "/app/"],
  ])("without a router under %s, %s loads %s", async (base, url, address) => {
    const response = new Response("flight", {
      headers: { "content-type": "text/x-component" },
    });
    Object.defineProperties(response, {
      redirected: { value: true },
      url: { value: `http://localhost${url}` },
    });
    vi.stubGlobal("fetch", vi.fn(async () => response));
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });

    await createCallServer(base)("src/actions.ts#go", []);

    expect(assign.mock.calls).toEqual([[address]]);
  });

  it("hands the router the target route with its search string", async () => {
    const response = new Response("flight", {
      headers: { "content-type": "text/x-component" },
    });
    Object.defineProperties(response, {
      redirected: { value: true },
      url: { value: "http://localhost/search/index.rsc?q=hello" },
    });
    vi.stubGlobal("fetch", vi.fn(async () => response));
    const onRedirect = vi.fn();

    await createCallServer("/", { onRedirect })("src/actions.ts#go", []);

    expect(onRedirect).toHaveBeenCalledWith("/search?q=hello", "target page");
  });
});
