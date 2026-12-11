import { describe, expect, it } from "vitest";
import { isRendered } from "../src/navcommands.js";

// Whether a page counts as loaded. The transport that asks it is the rig's
// business (test/../rig/tabs.mjs, "a page that never fires its load event"),
// and that is the half that went wrong three times: readyState over CDP
// before the attach, then the selector scan which needs layout a background
// tab never gets, then chrome.scripting which queues until document_idle and
// so hangs forever on a page that never reaches it.
//
// This file owns only the decision.
describe("is the page usable yet", () => {
  it("yes once the load event has fired", () => {
    expect(isRendered({ readyState: "complete", kids: 0, chars: 0 })).toBe(true);
  });

  it("yes when it has content, even though it still says loading", () => {
    // The Proxmox case: painted, usable, and permanently "loading" because
    // it holds a connection open from first paint.
    expect(isRendered({ readyState: "loading", kids: 12, chars: 400 })).toBe(true);
  });

  it("no on an empty document that is still loading", () => {
    expect(isRendered({ readyState: "loading", kids: 0, chars: 0 })).toBe(false);
  });

  it("no when there are elements but no text yet", () => {
    // A parsed <head> and an empty <body> shell is not a rendered page.
    expect(isRendered({ readyState: "loading", kids: 2, chars: 0 })).toBe(false);
  });

  it("no when the probe could not answer", () => {
    // null is both "the probe failed" and "the probe timed out". Treating
    // either as ready would call a blank tab loaded.
    expect(isRendered(null)).toBe(false);
  });
});
