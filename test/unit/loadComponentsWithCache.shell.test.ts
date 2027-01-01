import React from "react";
import { describe, expect, it, vi } from "vitest";

// The worker modules read workerData at module scope (state.server.ts throws
// without it), so the mock must be in place before the first import — same
// bootstrap as loadComponentsWithCache.stripHtml.test.ts.
vi.mock("node:worker_threads", () => ({
  workerData: {
    userOptions: {
      projectRoot: "/test-project",
      moduleBasePath: "",
      verbose: false,
    },
    resolvedConfig: { logLevel: "silent" },
  },
  parentPort: null,
}));

import { loadComponentsWithCache } from "../../plugin/worker/rsc/messageHandler.server.js";
import { getCondition } from "../../plugin/config/getCondition.js";
import { redirect } from "../../plugin/router/loaderSignals.js";

// The dev-shell head-merge renders the Html wrapper around the / page.
// An app Html that builds its <head> from pageProps (title, meta) needs the
// route's props there too, or it throws and the dev page loses its head.

const isReactServer = getCondition() === "react-server";

const Page = () => null;

const loader = async (id?: string) => {
  const base = String(id).split("#")[0];
  if (base === "virtual:props")
    return { props: (url: string) => ({ title: "Home", url }) };
  if (base === "virtual:broken-props")
    return {
      props: () => {
        throw new Error("props failed");
      },
    };
  if (base === "virtual:redirect-props")
    return {
      props: () => {
        throw redirect("/login");
      },
    };
  return { Page };
};

describe.skipIf(!isReactServer)("worker shell render", () => {
  it("hands the route's props to the Html and keeps the page", async () => {
    const result = await loadComponentsWithCache({
      shell: true,
      pagePath: "virtual:page",
      propsPath: "virtual:props",
      url: "/",
      loader,
    });
    expect(result.PageComponent).toBe(Page);
    expect(result.pageProps).toEqual({ title: "Home", url: "/" });
  });

  it("gives an empty object when the props redirect", async () => {
    const result = await loadComponentsWithCache({
      shell: true,
      pagePath: "virtual:page",
      propsPath: "virtual:redirect-props",
      url: "/",
      loader,
    });
    expect(result.PageComponent).toBe(React.Fragment);
    expect(result.pageProps).toEqual({});
  });

  it("gives an empty object for a route without page or props", async () => {
    const result = await loadComponentsWithCache({
      shell: true,
      pagePath: "",
      url: "/",
      loader,
    });
    expect(result.PageComponent).toBe(React.Fragment);
    expect(result.pageProps).toEqual({});
  });

  it("gives an empty object when the props fail to load", async () => {
    const result = await loadComponentsWithCache({
      shell: true,
      pagePath: "virtual:page",
      propsPath: "virtual:broken-props",
      url: "/",
      loader,
    });
    expect(result.PageComponent).toBe(React.Fragment);
    expect(result.pageProps).toEqual({});
  });
});
