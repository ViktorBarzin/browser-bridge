// The service worker entry point, and the only file in this extension that
// registers a chrome listener at module top level.
//
// MV3 makes that placement a decision rather than a style. A listener
// registered synchronously in the first turn of this script is recorded by
// Chrome as "start this extension when that event fires". A listener
// registered later, after any await, exists only while the worker happens to
// be alive.
//
// Both behaviours are wanted, for different events, so the split is explicit:
//
//   HERE, at top level, exactly five listeners. Each one either has to start
//   a dead worker (the alarm, which is survival mechanism 3 and the only
//   thing that recovers an idle-killed worker) or is delivered once and
//   never again if it is missed (onInstalled), or is a request from a page
//   or the popup that is waiting for an answer right now.
//
//   NOT HERE: chrome.webNavigation. A top-level webNavigation listener is a
//   wake source, so a dormant install would start its worker on every page
//   load in the browser. It lives in navwatch.ts, attached only while
//   something is waiting on a navigation, which is survival mechanism 5.
//
// Everything below is one line of delegation. The work is in spine.ts, so
// this file stays short enough to audit against the rule above.

import { ALARMS } from "./config.js";
import { createChromeExecutor } from "./executor.js";
import { isSpineRequest, type SpineResponse } from "./messages.js";
import { logger } from "./log.js";
import { Spine, chromeSpineDeps } from "./spine.js";

const log = logger("sw");
const spine = new Spine(chromeSpineDeps);

// The executor runs the actions: the debugger, the tab handles, the groups
// and the overlay. It is installed before activation, so a stream that
// opens in the next line has somewhere to deliver.
spine.useSink(createChromeExecutor(spine.services(), chromeSpineDeps.version));

// Fires once per install and per update, and never again. A storage clear
// looks like a fresh install to everything except this event, which is why
// activate() re-checks for a credential on every worker life as well.
// Top level, because it is delivered once: miss it and the staged update
// waits for a Chrome restart. See Spine.onUpdateAvailable for why the
// extension has to apply it itself rather than wait to go idle.
chrome.runtime.onUpdateAvailable.addListener(() => {
  void spine.onUpdateAvailable().catch((err: unknown) => log.error("onUpdateAvailable failed", err));
});

chrome.runtime.onInstalled.addListener((details) => {
  // The reason matters: "update" fires for every release from our own update
  // URL and "chrome_update" for every Chrome upgrade. Only "install" is a new
  // install, and only that may open a tab.
  void spine.onInstalled(details.reason).catch((err: unknown) => log.error("onInstalled failed", err));
});

// Fires when Chrome starts with this profile.
chrome.runtime.onStartup.addListener(() => {
  void spine.activate().catch((err: unknown) => log.error("startup activation failed", err));
});

// Survival mechanism 3. This is what runs in a worker Chrome killed: the
// alarm is delivered TO the worker, so Chrome starts it in order to deliver.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARMS.wake) {
    return;
  }
  void spine.onWake().catch((err: unknown) => log.error("the wake alarm failed", err));
});

/**
 * Whether a message came from one of this extension's own pages, the popup
 * or connect.html, rather than from a script running inside a web page.
 */
function fromOwnPage(sender: chrome.runtime.MessageSender): boolean {
  return (
    sender.id === chrome.runtime.id &&
    typeof sender.url === "string" &&
    sender.url.startsWith(chrome.runtime.getURL(""))
  );
}

// The popup and connect.html. Returning true keeps the response channel open
// for the async answer, which is required and is easy to lose in a refactor.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isSpineRequest(message)) {
    sendResponse({ type: "error", message: "unrecognised request" } satisfies SpineResponse);
    return false;
  }
  // bb/pair points this browser at a server and hands it every tab. Only a
  // page a person is looking at may send it, never a script the extension
  // injected into a web page.
  if (message.type === "bb/pair" && !fromOwnPage(sender)) {
    log.warn("refused a pairing request that did not come from the extension's own pages");
    sendResponse({
      type: "error",
      message: "pairing is accepted only from the extension's own pages",
    } satisfies SpineResponse);
    return false;
  }
  spine
    .onMessage(message)
    .then(sendResponse)
    .catch((err: unknown) => {
      log.error("a popup request failed", err);
      sendResponse({ type: "error", message: String(err) } satisfies SpineResponse);
    });
  return true;
});

// The enrolment and pair pages, which are the only origins
// externally_connectable admits. The origin is checked again inside.
chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  spine
    .onHandoff(message, sender)
    .then(sendResponse)
    .catch((err: unknown) => {
      log.error("a credential handoff failed", err);
      sendResponse({ ok: false, reason: String(err) });
    });
  return true;
});

// Bring the extension up. A worker started for any reason at all, including
// one started only to deliver an alarm, comes back to a connected stream
// through this line.
void spine.activate().catch((err: unknown) => log.error("activation failed", err));
