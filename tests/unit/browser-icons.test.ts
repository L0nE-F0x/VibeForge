import { describe, expect, it } from "vitest";
import { IconBook, pictureType, rankIcons, readFavicon, slimIco } from "../../electron/browser-icons.js";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

/** An .ico holding one entry per width, each `width` bytes long. */
function ico(...widths: number[]): Buffer {
  const head = Buffer.alloc(6 + widths.length * 16);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(widths.length, 4);
  let offset = head.length;
  widths.forEach((width, i) => {
    head[6 + i * 16] = width;
    head.writeUInt32LE(width, 6 + i * 16 + 8);
    head.writeUInt32LE(offset, 6 + i * 16 + 12);
    offset += width;
  });
  return Buffer.concat([head, ...widths.map((width) => Buffer.alloc(width, width))]);
}

describe("a page's icons", () => {
  it("are tried best first, with the site's own /favicon.ico last", () => {
    expect(rankIcons(["https://a.example/icon-512x512.png", "https://a.example/icon-32x32.png", "https://a.example/mark.svg"], "https://a.example/page")).toEqual([
      "https://a.example/mark.svg",
      "https://a.example/icon-32x32.png",
      "https://a.example/icon-512x512.png",
      "https://a.example/favicon.ico",
    ]);
    expect(rankIcons([], "https://a.example/page")).toEqual(["https://a.example/favicon.ico"]);
    expect(rankIcons(["javascript:alert(1)", "file:///x.png", 7], "about:blank")).toEqual([]);
  });

  it("are known by their bytes, whatever the server calls them", async () => {
    expect([pictureType(PNG), pictureType(Buffer.from(SVG)), pictureType(Buffer.from("<html><svg/></html>")), pictureType(ico(16))]).toEqual(["image/png", "image/svg+xml", null, "image/x-icon"]);
    const dressed = `\uFEFF <?xml version="1.0"?>\n<!-- a > b --><!DOCTYPE svg PUBLIC "x">\n<!--2-->${SVG}`;
    expect(pictureType(Buffer.from(dressed))).toBe("image/svg+xml");
    // One written to keep a pattern busy is turned down at once.
    const began = performance.now();
    expect(pictureType(Buffer.from(`<!--${"--><!--".repeat(500)}`))).toBeNull();
    expect(pictureType(Buffer.from(`<!--${"--><!--".repeat(500)}--><p>`))).toBeNull();
    expect(performance.now() - began).toBeLessThan(500);
    const from = (body: string | Buffer, type?: string) => readFavicon({ fetch: async () => new Response(body as BodyInit, type ? { headers: { "Content-Type": type } } : {}) } as never, "https://a.example/i");
    expect(await from(PNG, "application/octet-stream")).toMatch(/^data:image\/png;base64,/);
    expect(await from(SVG)).toMatch(/^data:image\/svg\+xml;base64,/);
    // A sign-in page answered in the icon's place.
    expect(await from("<html>Sign in</html>", "image/png")).toBeNull();
  });

  it("may be written in the page itself", async () => {
    expect(await readFavicon(null, `data:image/svg+xml,${encodeURIComponent(SVG)}`)).toBe(`data:image/svg+xml;base64,${Buffer.from(SVG).toString("base64")}`);
  });

  it("go with cookies to the page's own site only", async () => {
    const asked: Array<[string, string | undefined]> = [];
    const from = { fetch: async (url: string, init?: RequestInit) => (asked.push([url, init?.credentials]), new Response(PNG as BodyInit)) } as never;
    await readFavicon(from, "https://a.example/i.png", "https://a.example/");
    await readFavicon(from, "https://cdn.example/i.png", "https://a.example/");
    expect(asked).toEqual([["https://a.example/i.png", "include"], ["https://cdn.example/i.png", "omit"]]);
  });

  it("keep only the size a tab needs out of an .ico", () => {
    const slim = slimIco(ico(16, 48, 32, 128));
    expect(slim.readUInt16LE(4)).toBe(1);
    expect(slim[6]).toBe(32);
    expect(slim.subarray(22)).toEqual(Buffer.alloc(32, 32));
  });
});

describe("the icons kept", () => {
  it("answer for a site's other pages, and go with the history", () => {
    const book = new IconBook({ "https://old.example": "data:old" });
    book.set("https://a.example/one", "data:one");
    const revAfterFirst = book.rev;
    book.set("https://a.example/two", "data:two");
    expect(book.rev).toBeGreaterThan(revAfterFirst);
    expect(book.all()["https://a.example/one"]).toBe("data:one");
    expect(book.all()["https://a.example/two"]).toBe("data:two");
    expect(book.get("https://a.example/three")).toBe("data:two");
    expect(book.get("https://old.example/x")).toBe("data:old");
    book.keep(["https://a.example/one"]);
    expect(book.saved()).toEqual({ "https://a.example": "data:two" });
    expect(book.get("https://old.example/x")).toBeNull();
  });
});
