// The locator engine for chrome.scripting, built to dist/locate.js.
//
// wait-for scans the page with chrome.scripting rather than the debugger,
// and chrome.scripting passes JSON arguments only, so locateAll cannot ride
// along as an argument the way inPage sends it over CDP. The scanner
// injects this file first; it leaves locateAll on the extension's isolated
// world global, where scanScript finds it. The code is in the package, so
// nothing is evaluated from a string.

import { locateAll } from "./page.js";
import { LOCATE_GLOBAL } from "./scan.js";

(globalThis as unknown as Record<string, typeof locateAll>)[LOCATE_GLOBAL] = locateAll;
