// chrome.webNavigation, registered only while something is waiting on a
// navigation. Survival mechanism 5.
//
// Two separate costs make a top-level webNavigation listener wrong, and only
// the first one is in the protocol's list.
//
// A listener registered synchronously at the top level of a service worker is
// persisted by Chrome as "wake this extension for this event". A dormant
// install then starts its worker on every page load in the browser, which
// drains a laptop battery and is the kind of thing that gets an extension
// uninstalled. Registering after an await gives a listener that works while
// the worker is alive and wakes nothing when it is not.
//
// The second cost is the mirror image. A non-persistent listener still
// receives events while the worker happens to be alive, and every delivery
// resets Chrome's idle timer, so a listener left registered on a busy browser
// keeps the worker alive indefinitely for no reason. That is why this is
// reference counted rather than registered once at activation: the listeners
// exist while a load is being waited on, and not one page load longer.

import { logger } from "./log.js";

const log = logger("navwatch");

export interface NavigationEvent {
  tabId: number;
  frameId: number;
  url: string;
  kind: "committed" | "completed" | "error";
  /** Set on kind "error", naming what Chrome said went wrong. */
  error?: string;
}

export type NavigationListener = (event: NavigationEvent) => void;

interface ChromeNavDetails {
  tabId: number;
  frameId: number;
  url: string;
}

interface ChromeNavErrorDetails extends ChromeNavDetails {
  error: string;
}

/**
 * Hands out navigation events to whoever is waiting, and holds the Chrome
 * listeners only while somebody is.
 */
export class NavigationWatch {
  private listeners = new Set<NavigationListener>();
  private registered = false;

  private readonly onCommitted = (details: ChromeNavDetails): void => {
    this.fan({ tabId: details.tabId, frameId: details.frameId, url: details.url, kind: "committed" });
  };

  private readonly onCompleted = (details: ChromeNavDetails): void => {
    this.fan({ tabId: details.tabId, frameId: details.frameId, url: details.url, kind: "completed" });
  };

  private readonly onError = (details: ChromeNavErrorDetails): void => {
    this.fan({
      tabId: details.tabId,
      frameId: details.frameId,
      url: details.url,
      kind: "error",
      error: details.error,
    });
  };

  /**
   * Subscribes and returns the unsubscribe. The Chrome listeners go up on the
   * first subscriber and come down with the last one.
   */
  subscribe(listener: NavigationListener): () => void {
    this.listeners.add(listener);
    this.register();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.unregister();
      }
    };
  }

  /** Whether the Chrome listeners are currently attached. */
  isRegistered(): boolean {
    return this.registered;
  }

  /** Drops every subscriber and the Chrome listeners with them. */
  releaseAll(): void {
    this.listeners.clear();
    this.unregister();
  }

  private fan(event: NavigationEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        log.warn("a navigation listener threw", err);
      }
    }
  }

  private register(): void {
    if (this.registered) {
      return;
    }
    try {
      chrome.webNavigation.onCommitted.addListener(this.onCommitted);
      chrome.webNavigation.onCompleted.addListener(this.onCompleted);
      chrome.webNavigation.onErrorOccurred.addListener(this.onError);
      this.registered = true;
      log.debug("navigation listeners attached");
    } catch (err) {
      log.warn("could not attach navigation listeners", err);
    }
  }

  private unregister(): void {
    if (!this.registered) {
      return;
    }
    try {
      chrome.webNavigation.onCommitted.removeListener(this.onCommitted);
      chrome.webNavigation.onCompleted.removeListener(this.onCompleted);
      chrome.webNavigation.onErrorOccurred.removeListener(this.onError);
    } catch (err) {
      log.warn("could not detach navigation listeners", err);
    }
    this.registered = false;
    log.debug("navigation listeners detached");
  }
}
