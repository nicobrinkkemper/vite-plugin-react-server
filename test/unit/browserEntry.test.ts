import { describe, expect, it } from "vitest";
import {
  browserEntryFiles,
  clientEntryKey,
} from "../../plugin/bundle/browserEntry.js";

const projectRoot = "/app";

describe("clientEntryKey", () => {
  it.each([
    "src/client.tsx",
    "./src/client.tsx",
    "/src/client.tsx",
    "/app/src/client.tsx",
  ])("keys %s the way Vite's manifest does", (clientEntry) => {
    expect(clientEntryKey({ clientEntry, projectRoot })).toBe("src/client.tsx");
  });

  it("has no key without the option", () => {
    expect(
      clientEntryKey({ clientEntry: undefined, projectRoot })
    ).toBeUndefined();
  });
});

describe("browserEntryFiles", () => {
  const html = { file: "assets/index-a.js" };
  const entry = { file: "assets/client-b.js" };
  const options = { clientEntry: "src/client.tsx", projectRoot };

  it("is the html's chunk when no clientEntry is set", () => {
    expect(
      browserEntryFiles(
        { "index.html": html, "src/client.tsx": entry },
        { clientEntry: undefined, projectRoot }
      )
    ).toEqual(["assets/index-a.js"]);
  });

  it("is the clientEntry's chunk when the html has no record", () => {
    expect(browserEntryFiles({ "src/client.tsx": entry }, options)).toEqual([
      "assets/client-b.js",
    ]);
  });

  it("is both when the html keeps scripts of its own, each file once", () => {
    expect(
      browserEntryFiles(
        { "index.html": html, "src/client.tsx": entry },
        options
      )
    ).toEqual(["assets/index-a.js", "assets/client-b.js"]);
    expect(
      browserEntryFiles(
        { "index.html": entry, "src/client.tsx": entry },
        options
      )
    ).toEqual(["assets/client-b.js"]);
  });

  it("is empty without a manifest or an entry", () => {
    expect(browserEntryFiles(undefined, options)).toEqual([]);
    expect(browserEntryFiles({}, options)).toEqual([]);
  });
});
