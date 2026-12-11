// @vitest-environment happy-dom
//
// The locator engine, run against a real DOM rather than a stub, because
// what it matches IS the behaviour. happy-dom does no layout, so every
// element measures zero by zero here; the visibility preference is checked
// with an explicit display:none instead.

import { beforeEach, describe, expect, it } from "vitest";
import { locateAll, queryAll, readStorage, pageSnapshot, scrollPage } from "../src/page.js";
import { LOCATE_GLOBAL, scanScript } from "../src/scan.js";

function html(markup: string): void {
  document.body.innerHTML = markup;
}

function ids(elements: Element[]): string[] {
  return elements.map((element) => element.id);
}

describe("locateAll", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("keeps plain CSS working", () => {
    html(`<p id="a" class="x"></p><p id="b" class="x"></p>`);
    const found = locateAll(".x");
    expect(found.invalid).toBe(false);
    expect(ids(found.elements)).toEqual(["a", "b"]);
    expect(found.first?.id).toBe("a");
  });

  it("calls broken CSS invalid instead of throwing", () => {
    const found = locateAll("!!");
    expect(found.invalid).toBe(true);
    expect(found.elements).toEqual([]);
    expect(found.reason).toContain("css");
  });

  it("matches text case-insensitively and returns only the innermost element", () => {
    html(`<div id="outer"><span id="inner">View full Activity details</span></div><p id="other">nope</p>`);
    const found = locateAll("text=activity DETAILS");
    expect(ids(found.elements)).toEqual(["inner"]);
  });

  it("keeps two separate innermost matches and drops their shared ancestor", () => {
    html(`<ul id="list"><li id="one">Save</li><li id="two">Save as</li></ul>`);
    expect(ids(locateAll("text=save").elements)).toEqual(["one", "two"]);
  });

  it("matches text with a regex and its flags", () => {
    html(`<button id="b1">CREATE A NEW MAP</button><button id="b2">Create</button>`);
    expect(ids(locateAll("text=/^create$/i").elements)).toEqual(["b2"]);
  });

  it("ignores script and style text", () => {
    html(`<script id="s">var save = 1;</script><style>.save{}</style><b id="real">save</b>`);
    expect(ids(locateAll("text=save").elements)).toEqual(["real"]);
  });

  it("refuses a broken regex with a reason", () => {
    const found = locateAll("text=/(/");
    expect(found.invalid).toBe(true);
    expect(found.reason).toContain("regex");
  });

  it("finds an implicit button role by its accessible name", () => {
    html(`<button id="save">Save</button><button id="saveas">Save as</button><a id="l" href="/x">Save</a>`);
    expect(ids(locateAll('role=button[name="Save"]').elements)).toEqual(["save"]);
    expect(ids(locateAll("role=button").elements)).toEqual(["save", "saveas"]);
  });

  it("finds links only when they have an href", () => {
    html(`<a id="real" href="/x">Docs</a><a id="anchor" name="top">Docs</a>`);
    expect(ids(locateAll("role=link[name=Docs]").elements)).toEqual(["real"]);
  });

  it("honours an explicit role attribute over the tag", () => {
    html(`<div id="m" role="menuitem">Wide</div><div id="n">Wide</div>`);
    expect(ids(locateAll('role=menuitem[name="wide"]').elements)).toEqual(["m"]);
  });

  it("names elements from aria-label, aria-labelledby, label, placeholder, alt, title and value", () => {
    html(`
      <button id="aria" aria-label="Close dialog">x</button>
      <span id="lbl">Search the site</span><input id="by" type="search" aria-labelledby="lbl">
      <label for="email">Email address</label><input id="email" type="email">
      <label><input id="wrapped" type="checkbox"> Remember me</label>
      <textarea id="ph" placeholder="Write a note"></textarea>
      <img id="pic" alt="Company logo" src="x.png">
      <button id="tt" title="Settings"></button>
      <input id="val" type="submit" value="Send now">
    `);
    expect(ids(locateAll('role=button[name="Close dialog"]').elements)).toEqual(["aria"]);
    expect(ids(locateAll('role=searchbox[name="Search the site"]').elements)).toEqual(["by"]);
    expect(ids(locateAll('role=textbox[name="Email address"]').elements)).toEqual(["email"]);
    expect(ids(locateAll('role=checkbox[name="Remember me"]').elements)).toEqual(["wrapped"]);
    expect(ids(locateAll('role=textbox[name="Write a note"]').elements)).toEqual(["ph"]);
    expect(ids(locateAll('role=img[name="Company logo"]').elements)).toEqual(["pic"]);
    expect(ids(locateAll('role=button[name="Settings"]').elements)).toEqual(["tt"]);
    expect(ids(locateAll('role=button[name="Send now"]').elements)).toEqual(["val"]);
  });

  it("matches a role name by regex", () => {
    html(`<h2 id="h">Day 3: Yosemite</h2><h2 id="g">Day 4: Pismo</h2>`);
    expect(ids(locateAll("role=heading[name=/yosemite/i]").elements)).toEqual(["h"]);
  });

  it("refuses a role locator it cannot parse", () => {
    const found = locateAll("role=button[name=");
    expect(found.invalid).toBe(true);
    expect(found.reason).toContain("role=");
  });

  it("prefers the first visible match for commands that act on one element", () => {
    html(`<button id="hidden" style="display:none">Save</button><button id="shown">Save</button>`);
    const found = locateAll("text=save");
    expect(ids(found.elements)).toEqual(["hidden", "shown"]);
    // happy-dom lays nothing out, so "visible" here is display, visibility
    // and opacity only; the first match that is not hidden by style wins.
    expect(found.first?.id).toBe("shown");
  });
});

describe("queryAll with filters", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("filters by text, keeps hidden ones out when asked, and returns only the named attributes", () => {
    html(`
      <button id="a" data-value="1" aria-label="Save place" class="c">Save</button>
      <button id="b" data-value="2" class="c" style="display:none">Save copy</button>
      <button id="c" data-value="3" class="c">Share</button>
    `);
    const read = queryAll(
      { selector: "button", max: 10, attrs: false, text: "save", visibleOnly: true, attrNames: ["data-value", "aria-label"] },
      locateAll,
    );
    expect(read.count).toBe(1);
    expect(read.matches.map((match) => match.attrs)).toEqual([{ "data-value": "1", "aria-label": "Save place" }]);
  });

  it("takes a regex text filter", () => {
    html(`<a id="x" href="/a">Full activity</a><a id="y" href="/b">Status tracker</a><a id="z" href="/c">Home</a>`);
    const read = queryAll(
      { selector: "a", max: 10, attrs: false, text: "/activity|status tracker/i", visibleOnly: false, attrNames: ["href"] },
      locateAll,
    );
    expect(read.matches.map((match) => match.attrs?.["href"])).toEqual(["/a", "/b"]);
  });

  it("accepts a locator as the selector", () => {
    html(`<button id="a">Create</button><a id="b" href="/x">Create</a>`);
    const read = queryAll(
      { selector: "role=button[name=Create]", max: 10, attrs: true, text: "", visibleOnly: false, attrNames: [] },
      locateAll,
    );
    expect(read.matches.map((match) => match.attrs?.["id"])).toEqual(["a"]);
  });
});

describe("the page state, storage and scroll helpers", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    localStorage.clear();
    sessionStorage.clear();
  });

  it("reports url, title, viewport and frames", () => {
    document.title = "A page";
    html(`<iframe id="f" src="https://example.com/embed"></iframe>`);
    const state = pageSnapshot({ maxFrames: 5 });
    expect(state.title).toBe("A page");
    expect(typeof state.viewport.width).toBe("number");
    expect(state.frames.map((frame) => frame.src)).toEqual(["https://example.com/embed"]);
    expect(["visible", "hidden"]).toContain(state.visibilityState);
  });

  it("lists localStorage under a prefix and truncates long values", () => {
    localStorage.setItem("tl:viewmode:v1:a", "grid");
    localStorage.setItem("tl:viewmode:v1:b", "x".repeat(50));
    localStorage.setItem("other", "nope");
    const read = readStorage({ session: false, prefix: "tl:viewmode", max: 10, maxValueChars: 10 });
    expect(read.count).toBe(2);
    expect(read.items).toEqual([
      { key: "tl:viewmode:v1:a", value: "grid", truncated: false },
      { key: "tl:viewmode:v1:b", value: "x".repeat(10), truncated: true },
    ]);
  });

  it("reads sessionStorage when asked", () => {
    sessionStorage.setItem("k", "v");
    const read = readStorage({ session: true, prefix: "", max: 10, maxValueChars: 100 });
    expect(read.items).toEqual([{ key: "k", value: "v", truncated: false }]);
  });

  it("scrolls a container by an offset and reports where it ended up", () => {
    html(`<div id="pane" style="overflow:auto;height:100px"><div style="height:1000px"></div></div>`);
    const outcome = scrollPage({ selector: "", container: "#pane", dx: 0, dy: 300 }, locateAll);
    expect(outcome.found).toBe(true);
    expect(outcome.container?.scrollTop).toBe(300);
    expect((document.getElementById("pane") as HTMLElement).scrollTop).toBe(300);
  });

  it("says when the container matches nothing", () => {
    const outcome = scrollPage({ selector: "", container: "text=no such pane", dx: 0, dy: 10 }, locateAll);
    expect(outcome.found).toBe(false);
  });
});

describe("the wait-for scan", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    (globalThis as unknown as Record<string, unknown>)[LOCATE_GLOBAL] = locateAll;
  });

  it("reads the locator engine from the global locate.js leaves", () => {
    expect(LOCATE_GLOBAL).toBe("__bbLocateAll");
  });

  it("matches a text= locator and a role= locator", () => {
    html(`<button id="b">Saved</button>`);
    expect(scanScript({ texts: [], selector: "text=saved", gone: false })).toEqual({
      what: "selector",
      detail: "text=saved",
    });
    expect(scanScript({ texts: [], selector: 'role=button[name="Saved"]', gone: false })?.what).toBe("selector");
  });

  it("waits for a locator to go away", () => {
    html(`<p>nothing here</p>`);
    expect(scanScript({ texts: [], selector: "text=Loading", gone: true })?.what).toBe("selector");
    expect(scanScript({ texts: [], selector: "text=Loading", gone: false })).toBeNull();
  });
});
