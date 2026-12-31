import { describe, it, expect } from "vitest";
import { extractHeadTagsFromFlight } from "../../plugin/dev-server/devShellHeadFlight.js";

/**
 * Wire-shaped flight rows (N:JSON model rows) for a full-document render:
 * html > (head, body). Mirrors the esm flight model format — element tuples
 * ["$", tag, key, props] with nested children.
 */
const PAYLOAD = [
  `0:["$","html",null,{"lang":"en","children":[["$","head",null,{"children":[["$","meta",null,{"charSet":"utf-8"}],["$","meta",null,{"name":"viewport","content":"width=device-width, initial-scale=1"}],["$","title",null,{"children":"My App — Home"}],["$","link",null,{"rel":"stylesheet","href":"/assets/main.css","precedence":"high"}],["$","style",null,{"children":":root{--x:1}"}],["$","script",null,{"type":"module","src":"/entry.js"}]]}],["$","body",null,{"children":["$","div",null,{"id":"root"}]}]]}]`,
  `1:{"name":"Page","env":"Server"}`,
].join("\n");

describe("extractHeadTagsFromFlight", () => {
  const tags = extractHeadTagsFromFlight(PAYLOAD);

  it("extracts whitelisted head elements in order", () => {
    expect(tags.map((t) => t.tag)).toEqual([
      "meta",
      "meta",
      "title",
      "link",
      "style",
    ]);
  });

  it("maps React prop names to HTML attribute names", () => {
    expect(tags[0].attrs).toEqual({ charset: "utf-8" });
  });

  it("keeps title and style children, and stringifies attr values", () => {
    expect(tags.find((t) => t.tag === "title")?.children).toBe(
      "My App — Home"
    );
    expect(tags.find((t) => t.tag === "style")?.children).toBe(":root{--x:1}");
    expect(tags.find((t) => t.tag === "link")?.attrs).toMatchObject({
      rel: "stylesheet",
      href: "/assets/main.css",
      precedence: "high",
    });
  });

  it("excludes scripts", () => {
    expect(tags.some((t) => t.tag === "script")).toBe(false);
  });

  it("returns [] when the head is behind a row that is missing", () => {
    const lazy = `0:["$","html",null,{"children":"$L1"}]`;
    expect(extractHeadTagsFromFlight(lazy)).toEqual([]);
  });

  it("returns [] for payloads without a document head", () => {
    const headless = `0:["$","div",null,{"children":"page only"}]`;
    expect(extractHeadTagsFromFlight(headless)).toEqual([]);
    expect(extractHeadTagsFromFlight("")).toEqual([]);
  });

  it("accepts dev-mode element tuples (owner/stack fields appended)", () => {
    const dev = `0:["$","html",null,{"children":[["$","head",null,{"children":[["$","title",null,{"children":"Dev Title"},"$1","$8",1]]},"$1","$7",1],["$","body",null,{"children":"$c"},"$1","$b",1]]},"$1","$6",1]`;
    const tags = extractHeadTagsFromFlight(dev);
    expect(tags.map((t) => t.tag)).toEqual(["title"]);
    expect(tags[0].children).toBe("Dev Title");
  });

  it("skips non-JSON rows without throwing", () => {
    const noisy = "2:T5,hello\n" + PAYLOAD;
    expect(extractHeadTagsFromFlight(noisy).length).toBe(5);
  });

  /** A document whose head has these children, given as JSON, plus rows. */
  const doc = (headChildren: string, ...rows: string[]) =>
    [
      ...rows,
      `0:["$","html",null,{"children":[["$","head",null,{"children":${headChildren}}],["$","body",null,{}]]}]`,
    ].join("\n");
  const names = (payload: string | Uint8Array) =>
    extractHeadTagsFromFlight(payload).map((t) => t.attrs?.["name"] ?? t.tag);

  it("follows outlined rows in source order, through wrappers", () => {
    const payload = doc(
      `[["$","meta",null,{"name":"a"}],"$8",["$","$5",null,{"fallback":["$","meta",null,{"name":"fallback"}],"children":"$L9"}],["$","meta",null,{"name":"e"}]]`,
      `5:"$Sreact.suspense"`,
      `9:["$","$Sreact.fragment","k",{"children":["$","meta",null,{"name":"d"}]}]`,
      `8:[["$","meta",null,{"name":"b"}],["$","script",null,{"src":"/x.js"}],"$La"]`,
      `a:["$","meta",null,{"name":"c"}]`
    );
    expect(names(payload)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("follows a head that is outlined itself", () => {
    const payload = [
      `0:["$","html",null,{"children":"$L1"}]`,
      `1:["$","head",null,{"children":"$L2"}]`,
      `2:["$","meta",null,{"name":"a"}]`,
    ].join("\n");
    expect(names(payload)).toEqual(["a"]);
  });

  it("follows a path into a row, for elements, props and values", () => {
    const payload = doc(
      `["$8:0:props:children",["$","link",null,"$8:1:props"],["$","meta",null,{"name":"$8:1:props:rel"}]]`,
      `8:[["$","div",null,{"children":["$","meta",null,{"name":"a"}]}],["$","link",null,{"rel":"icon"}]]`
    );
    expect(extractHeadTagsFromFlight(payload).map((t) => t.attrs)).toEqual([
      { name: "a" },
      { rel: "icon" },
      { name: "icon" },
    ]);
  });

  it("undoes string escapes and leaves out values that are not text", () => {
    const [meta] = extractHeadTagsFromFlight(
      doc(`["$","meta",null,{"name":"$$8","content":"$undefined","id":"$L8"}]`)
    );
    expect(meta.attrs).toEqual({ name: "$8" });
  });

  it("joins the parts of a title and reads long text rows by byte length", () => {
    const css = `$é${":root{}\n0:[]\n".repeat(200)}`;
    const payload = [
      `9:T${Buffer.byteLength(css).toString(16)},${css}8:"Page"`,
      doc(
        `[["$","title",null,{"children":["$8"," ",2]}],["$","style",null,{"children":"$9"}]]`
      ),
    ].join("\n");
    const [title, style] = extractHeadTagsFromFlight(payload);
    expect(title.children).toBe("Page 2");
    expect(style.children).toBe(css);
  });

  it("steps over binary rows", () => {
    const payload = Buffer.concat([
      Buffer.from("7:o4,"),
      Buffer.from([0xff, 0x0a, 0xc3, 0x0a]),
      Buffer.from(doc(`["$","meta",null,{"name":"a"}]`)),
    ]);
    expect(names(payload)).toEqual(["a"]);
  });

  it("skips missing, failed, client and circular rows and keeps the rest", () => {
    const payload = doc(
      `["$L1","$L2",["$","$L3",null,{"children":["$","meta",null,{"name":"client"}]}],"$L4","$5","$L6",["$","meta",null,{"name":"ok"}]]`,
      `2:E{"digest":"","message":"boom"}`,
      `3:I["/src/x.client.tsx","X"]`,
      `4:"$L4"`,
      `5:[["$","meta",null,{"name":"loop"}],"$5","$L5","$5:1"]`,
      `6:"$7:0:props:children"`,
      `7:["$6"]`
    );
    expect(names(payload)).toEqual(["loop", "ok"]);
    expect(names(doc(`["$0",["$","meta",null,{"name":"ok"}]]`))).toContain("ok");
  });

  it("uses a title the page renders, only when the head has none", () => {
    const page = (head: string) =>
      [
        `8:[["$","svg",null,{"children":["$","title",null,{"children":"Icon"}]}],["$","title",null,{"children":"Page"}],["$","meta",null,{"name":"page"}]]`,
        `0:["$","html",null,{"children":[["$","head",null,{"children":${head}}],["$","body",null,{"children":"$L8"}]]}]`,
      ].join("\n");
    const titles = (head: string) =>
      extractHeadTagsFromFlight(page(head)).map((t) => t.children ?? t.tag);
    expect(titles(`["$","meta",null,{"name":"a"}]`)).toEqual(["meta", "Page"]);
    expect(titles(`["$","title",null,{"children":"Html"}]`)).toEqual(["Html"]);
    expect(titles(`["$","title",null,{}]`)).toEqual(["Page"]);
  });

  it("leaves out a title without text", () => {
    const payload = `0:["$","html",null,{"children":[["$","head",null,{"children":[["$","title",null,{}],["$","meta",null,{"name":"a"}]]}],["$","body",null,{"children":["$","title",null,{"children":""}]}]]}]`;
    expect(extractHeadTagsFromFlight(payload).map((t) => t.tag)).toEqual(["meta"]);
  });
});
