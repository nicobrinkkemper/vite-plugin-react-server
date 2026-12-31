// @vitest-environment happy-dom
import React, { act } from "react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";

// The real startClient over a stubbed transport: every fetch waits until the
// test answers it, so two hot updates can overlap in either order.
const transport = vi.hoisted(() => ({
  answers: [] as Array<(node: unknown) => void>,
  hotUpdate: () => {},
}));

vi.mock("../../plugin/utils/index.client.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../plugin/utils/index.client.js")
  >()),
  createReactFetcher: () =>
    new Promise((resolve) => transport.answers.push(resolve)),
  useRscHmr: (refetch: () => void) => {
    transport.hotUpdate = refetch;
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const answer = (fetch: number, node: ReactNode) =>
  act(async () => {
    transport.answers[fetch]!(node);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  });

it("keeps the newest edit when the older refetch answers last", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  const { startClient } = await import("../../plugin/router/startClient.js");
  startClient();
  await vi.waitFor(() => expect(transport.answers).toHaveLength(1));
  await answer(0, <p>start</p>);
  const root = document.getElementById("root")!;
  expect(root.textContent).toBe("start");

  transport.hotUpdate();
  transport.hotUpdate();
  expect(transport.answers).toHaveLength(3);
  await answer(2, <p>second edit</p>);
  await answer(1, <p>first edit</p>);

  expect(root.textContent).toBe("second edit");
});
