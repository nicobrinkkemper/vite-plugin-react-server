// @vitest-environment happy-dom
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real startClient over a transport that fails after the first page:
// the view cannot be shown, so the browser loads the document instead.
const transport = vi.hoisted(() => ({ fails: false }));

vi.mock("../../plugin/utils/index.client.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createReactFetcher: () =>
    transport.fails
      ? Promise.reject(new Error("no flight"))
      : Promise.resolve(<p>home</p>),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  });

beforeEach(() => {
  transport.fails = false;
  document.body.innerHTML = '<div id="root"></div>';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("startClient: a navigation whose flight fails", () => {
  it.each([
    ["/", "/target/?q=1", "/target/?q=1"],
    ["/app/", "/target/?q=1", "/app/target/?q=1"],
    ["/app/", "/app/x/", "/app/app/x/"],
  ])("under base %s, %s loads the document %s once", async (base, to, address) => {
    history.replaceState(null, "", base);
    const assign = vi
      .spyOn(window.location, "assign")
      .mockImplementation(() => {});
    const { startClient } = await import("../../plugin/router/startClient.js");
    const router = startClient({ moduleBaseURL: base });
    await settle();
    expect(document.getElementById("root")!.textContent).toBe("home");

    transport.fails = true;
    await act(async () => {
      router.navigate(to);
    });
    await settle();

    expect(assign.mock.calls).toEqual([[address]]);
  });
});
