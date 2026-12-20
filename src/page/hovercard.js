// Hovercard hook (page world).
//
// Two X apps run side by side during the rebuild rollout, so this hook is a
// dual adapter:
//
// - Classic app: watch #layers for `[data-testid="HoverCard"]`, wait for the
//   avatar container (the card's hydration signal), read the username from
//   the following link's pathname, and insert the line at the 3rd parent of
//   that anchor (the CP4T-verified pattern, plan Appendix A.4).
// - New app (no data-testid hooks left): the card is a Base UI portal card,
//   `[data-side]` inside `[data-base-ui-portal]`. Hydration is the avatar
//   image (`img[alt^="@"]`); the handle comes from the still-present
//   `/following` link, else the avatar alt, else the `@handle` link text;
//   the line goes right after the name/handle block (see insertLine).
//
// A selector miss renders nothing and warns once -- the page must never
// break because our selectors rotted.
//
// Live flow (Task 7): opening a card renders "analyzing…" and sends a score
// request for its handle; the line is clickable (refresh: back to loading +
// rb:score-refresh); and a card LEAVING the DOM aborts its in-flight request
// (per-card AbortController, after CANCEL_GRACE_MS -- a reopen for the same
// handle within the grace supersedes the cancel) and emits exactly one
// rb:score-cancel so the
// background releases the dedupe entry without consuming quota (Review
// Focus #2). The click listener is delegated on the document so it survives
// applyState's replaceWith.
//
// This runs in the PAGE world, which is untrusted. It makes no trust
// decisions: the handle it reads is a rendering key only. Score validation
// and dedupe happen in the extension world (src/shared/security.js, which is
// deliberately NOT bundled into this bundle).

import { createConfigReader } from "./inject-config.js";
import { createPageMessaging } from "./messaging.js";
import { applyState, createLineElement, LINE_CLASS } from "./render.js";

/** Selector registry. Mirrored by the Worker's /config selectors (Task 11).
 *  The tweet/socialContext scraper selectors are Phase-5 (D1) and absent. */
export const SELECTORS = {
  layers: "#layers",
  hoverCard: '[data-testid="HoverCard"]',
  avatarContainer: 'div[data-testid^="UserAvatar-Container"]',
  followingLink: '[href$="/following"]',
  // New-app (Base UI portal) card. `[data-side]` alone also matches menus
  // and tooltips, so a portal card must still pass isProfilePortalCard.
  portal: "[data-base-ui-portal]",
  portalCard: "[data-base-ui-portal] [data-side]",
  avatarImage: 'img[alt^="@"]',
};

/** How long the avatar poll waits before giving up on a card. */
export const AVATAR_TIMEOUT_MS = 2000;

/**
 * Grace before a removed card cancels its request. The new X app churns
 * card nodes on hover (old node out, fresh node in, same handle): an
 * instant cancel aborts the background run, the aborted run never
 * caches, and every churn restarts the FxTwitter fetch. Live logs showed
 * six identical score-requests per hover, each a fresh fetch. Within the
 * grace a reopen for the same handle supersedes the pending cancel; a
 * card that stays gone still cancels exactly once, just later.
 */
export const CANCEL_GRACE_MS = 600;

/**
 * Response type this world listens for. Now owned by the page-world bridge
 * module (a local literal there, for the same reason as here: the canonical
 * constant lives in src/shared/messaging.js, and importing it here would
 * bundle the trust gate into page.js). Re-exported for index.js; the
 * equality with the canonical constant is pinned by a test.
 */
export { PAGE_SCORE_RESPONSE_TYPE } from "./messaging.js";

/** Strip the handle out of a `/handle/following` pathname, or null. */
export function extractScreenName(followingPathname) {
  if (typeof followingPathname !== "string") return null;
  const match = followingPathname.match(/^\/([A-Za-z0-9_]{1,15})\/following$/);
  return match ? match[1] : null;
}

/** Strip the handle out of an avatar `alt` (`"@jack"`), or null. */
export function extractHandleFromAlt(alt) {
  if (typeof alt !== "string") return null;
  const match = alt.match(/^@([A-Za-z0-9_]{1,15})$/);
  return match ? match[1] : null;
}

const HANDLE_TEXT_RE = /^@([A-Za-z0-9_]{1,15})$/;

/** The `@handle` link inside a card (text is exactly the handle), or null. */
function findHandleLink(card) {
  for (const anchor of card.querySelectorAll?.("a[href]") || []) {
    if (HANDLE_TEXT_RE.test((anchor.textContent || "").trim())) return anchor;
  }
  return null;
}

/**
 * Handle from the card itself, for when there is no `/following` link:
 * the avatar image's `alt` first, then the `@handle` link text.
 */
function handleFromCard(card) {
  for (const img of card.querySelectorAll?.(SELECTORS.avatarImage) || []) {
    const handle = extractHandleFromAlt(img.getAttribute?.("alt"));
    if (handle) return handle;
  }
  const link = findHandleLink(card);
  return link ? extractHandleFromAlt((link.textContent || "").trim()) : null;
}

/**
 * A portal `[data-side]` element is a profile card only if it carries the
 * account's avatar image AND a link back to the account (`/following` or
 * the `@handle` link). Menus/tooltips in the same portal never qualify.
 */
function isProfilePortalCard(card) {
  let hasAvatar = false;
  for (const img of card.querySelectorAll?.(SELECTORS.avatarImage) || []) {
    if (extractHandleFromAlt(img.getAttribute?.("alt"))) {
      hasAvatar = true;
      break;
    }
  }
  if (!hasAvatar) return false;
  return Boolean(
    card.querySelector?.(SELECTORS.followingLink) || findHandleLink(card),
  );
}

/**
 * The name/handle block of a portal card: the smallest ancestor of the
 * `@handle` link that also contains the display-name link (`a[/handle]`
 * whose text is a name, not the handle and not the empty avatar link).
 * Structural only -- no class names, so a utility-CSS restyle cannot
 * move the insertion point. Null when the card has no such block.
 */
function findNameHandleBlock(card) {
  const handleLink = findHandleLink(card);
  const handle = handleLink
    ? extractHandleFromAlt((handleLink.textContent || "").trim())
    : null;
  if (!handleLink || !handle) return null;
  const profilePath = `/${handle}`;
  const hasNameLink = (el) => {
    for (const anchor of el.querySelectorAll?.("a[href]") || []) {
      if (anchor === handleLink) continue;
      let path = anchor.getAttribute("href");
      try {
        path = new URL(anchor.href).pathname;
      } catch {
        // Keep the raw href; the comparison below still applies.
      }
      if (path !== profilePath) continue;
      const text = (anchor.textContent || "").trim();
      if (text && !text.startsWith("@")) return true;
    }
    return false;
  };
  for (
    let el = handleLink.parentElement;
    el && el !== card;
    el = el.parentElement
  ) {
    if (hasNameLink(el)) return el;
  }
  return null;
}

/**
 * Default avatar wait: rAF poll for the card's hydration, bounded by
 * AVATAR_TIMEOUT_MS. `done(anchorOrNull)` fires once; `onTimeout` is a
 * separate, silent path.
 */
function defaultWaitForCard(card, done, onTimeout) {
  const started = performance.now();
  const step = () => {
    // Hydration signal, per app: the classic avatar container, or the new
    // app's avatar image (its alt carries the handle).
    if (
      card.querySelector(SELECTORS.avatarContainer) ||
      card.querySelector(SELECTORS.avatarImage)
    ) {
      done(card.querySelector(SELECTORS.followingLink));
      return;
    }
    if (performance.now() - started >= AVATAR_TIMEOUT_MS) {
      onTimeout();
      return;
    }
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(step);
    } else {
      setTimeout(step, 16);
    }
  };
  step();
}

/** Build the line element for a handle, tagged with the handle for debugging. */
function createLine(doc, handle) {
  const line = createLineElement(doc, { state: "loading" });
  line.setAttribute("data-ragebait-handle", handle);
  return line;
}

/**
 * Watch the hovercards.
 *
 * @param {object} deps
 * @param {Document} deps.document
 * @param {{warn: Function}} [deps.consoleLike]
 * @param {Function} [deps.waitForCard]  (card, done(anchor|null), onTimeout) => void
 * @param {object} [deps.messaging]  page-world bridge (createPageMessaging shape);
 *        defaults to a real bridge wired to this document's config tag. Send
 *        spies are injected by the tests.
 * @returns {{dispose: () => void, cards: Map<string, {handle: string, line: Element, card: Element, controller: AbortController}>}}
 */
export function createHovercardObserver({
  document: doc,
  consoleLike = console,
  waitForCard = defaultWaitForCard,
  messaging,
}) {
  // The observer belongs to the document it watches, not to whatever global
  // scope happens to exist.
  const ObserverCtor = doc.defaultView?.MutationObserver ??
    (typeof MutationObserver !== "undefined" ? MutationObserver : null);

  /** Handles with a live line, for the response router (see index.js). */
  const cards = new Map();
  /** Cards already processed, so a re-added card does not double-render. */
  const seen = new WeakSet();

  // The default bridge reads the session token from the config tag the
  // content script injects BEFORE page.js boots (provisionPageWorld order).
  const configReader = createConfigReader(doc);
  const bridge = messaging ?? createPageMessaging({
    win: doc.defaultView,
    getToken: () => configReader.getToken(),
    getOrigin: () => doc.defaultView?.location?.origin || "*",
  });

  /**
   * Watch one mounted #layers root for hovercards.
   *
   * @param {Element} root
   */
  function watchLayers(root) {
    const inner = new ObserverCtor(handleRecords);
    inner.observe(root, { childList: true, subtree: true });
    return inner;
  }

  // Portal watcher (body scope) for the new app's cards, which mount in a
  // Base UI portal outside #layers. Installed once a body exists; retried
  // from the #layers root watcher and the fallback poll while the classic
  // root is still missing. On install it scans for a card that is already
  // open, so a hover that beat the watcher is not lost.
  let portalWatcher = null;
  function watchPortal() {
    if (portalWatcher || !ObserverCtor || !doc.body) return false;
    portalWatcher = new ObserverCtor(handlePortalRecords);
    portalWatcher.observe(doc.body, { childList: true, subtree: true });
    for (const el of doc.querySelectorAll?.(SELECTORS.portalCard) || []) {
      if (isProfilePortalCard(el)) openCard(el);
    }
    return true;
  }

  /** Is this element a card we render into (classic, or a profile portal)? */
  function isCardElement(el) {
    if (typeof el?.matches !== "function") return false;
    if (el.matches(SELECTORS.hoverCard)) return true;
    return el.matches(SELECTORS.portalCard) && isProfilePortalCard(el);
  }

  /** Every card at or under a node, classic and portal, de-duplicated. */
  function cardsIn(node) {
    const found = [];
    const consider = (el) => {
      if (el && !found.includes(el)) found.push(el);
    };
    if (isCardElement(node)) consider(node);
    if (typeof node.querySelectorAll === "function") {
      for (const el of node.querySelectorAll(SELECTORS.hoverCard)) {
        consider(el);
      }
      for (const el of node.querySelectorAll(SELECTORS.portalCard)) {
        if (isProfilePortalCard(el)) consider(el);
      }
    }
    return found;
  }

  /** Process one observer batch: cards opening, and cards leaving the DOM. */
  function handleRecords(records) {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue; // elements only
        for (const card of cardsIn(node)) openCard(card);
      }
      for (const node of record.removedNodes) {
        if (node.nodeType !== 1) continue;
        releaseRemoved(node);
      }
    }
  }

  /**
   * Portal watcher batch (body scope). Gate before any subtree search: only
   * records at or inside `[data-base-ui-portal]` can carry a new-app card,
   * so busy timeline mutations cost one `closest` walk, not a querySelector
   * over every post. Removals are ungated -- the cards map is tiny and a
   * removed portal root must release its entry.
   */
  function handlePortalRecords(records) {
    for (const record of records) {
      const targetInPortal = record.target?.nodeType === 1 &&
        (record.target.matches?.(SELECTORS.portal) ||
          record.target.closest?.(SELECTORS.portal));
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        const inPortal = targetInPortal ||
          node.matches?.(SELECTORS.portal) ||
          node.matches?.(SELECTORS.portalCard) ||
          node.closest?.(SELECTORS.portal);
        if (!inPortal) continue;
        for (const card of cardsIn(node)) openCard(card);
      }
      for (const node of record.removedNodes) {
        if (node.nodeType !== 1) continue;
        releaseRemoved(node);
      }
    }
  }

  /**
   * A removed node covered the card: the card left the DOM. Abort its
   * in-flight request and tell the background to release the dedupe entry --
   * exactly once per card (the entry is deleted, so late responses and
   * further removal records can never cancel twice).
   */
  // Pending cancel timers, so dispose() can stop a grace-period cancel
  // that would otherwise fire after the observer is gone.
  const cancelTimers = new Set();
  let disposed = false;

  function releaseRemoved(node) {
    for (const [key, entry] of cards) {
      const covered = node === entry.card ||
        (typeof node.contains === "function" && node.contains(entry.card));
      if (!covered) continue;
      // A node detached and re-attached in the same turn is a move, not a
      // close (X re-parents cards): still connected when this runs, so the
      // line survives and no cancel is sent.
      if (entry.card.isConnected) continue;
      // Grace period (see CANCEL_GRACE_MS): cancel only if this entry is
      // still the live one for the handle when the timer fires. A reopen
      // replaces the map entry, which supersedes the pending cancel; the
      // new card's request dedupes into the still-running background run.
      const timer = setTimeout(() => {
        cancelTimers.delete(timer);
        if (disposed) return;
        if (cards.get(key) !== entry) return;
        if (entry.card.isConnected) return;
        cards.delete(key);
        entry.controller.abort();
        bridge.sendCancel(entry.handle);
      }, CANCEL_GRACE_MS);
      cancelTimers.add(timer);
    }
  }

  /** Delegated click: the line refreshes its handle's score. */
  function onDocumentClick(event) {
    const target = event?.target;
    if (!target || typeof target.closest !== "function") return;
    const line = target.closest(`.${LINE_CLASS}`);
    if (!line) return;
    const handle = line.getAttribute("data-ragebait-handle");
    if (!handle) return;
    const entry = cards.get(handle.toLowerCase());
    if (!entry || !entry.line.isConnected) return;
    // Back to "analyzing…" immediately, then ask for a fresh score.
    entry.line = applyState(entry.line, { state: "loading" });
    bridge.sendRefresh(entry.handle);
  }
  doc.addEventListener("click", onDocumentClick);

  if (!ObserverCtor) {
    // No observer support: nothing to watch, one warning, zero breakage.
    consoleLike.warn(
      `ragebait: hovercard root ${SELECTORS.layers} not available; not watching`,
    );
    return { dispose: () => {}, cards };
  }

  const root = doc.querySelector(SELECTORS.layers);
  let inner = root ? watchLayers(root) : null;
  let rootWatcher = null;
  // Fallback poll. Declared here, not next to setInterval below, because both
  // the observer callback and dispose() stop it.
  let pollInterval = null;
  const stopPoll = () => {
    if (pollInterval !== null) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  };

  if (!root) {
    // Production timing: page.js boots at document_start, but X mounts
    // #layers much later. Wait for it instead of giving up: one note now,
    // then a document-level watcher installs the real observer when (and if)
    // the root appears. If it never appears, this watcher simply idles.
    consoleLike.warn(
      `ragebait: ${SELECTORS.layers} not mounted yet; waiting for it`,
    );
    rootWatcher = new ObserverCtor((records) => {
      const mounted = doc.querySelector(SELECTORS.layers);
      if (mounted && !inner) {
        rootWatcher.disconnect();
        rootWatcher = null;
        consoleLike.info?.(
          "ragebait: #layers mounted — hovercard observer active",
        );
        inner = watchLayers(mounted);
      }
      // The observer found the root: the fallback poll has nothing left to do.
      if (mounted) stopPoll();
      watchPortal();
      if (inner) {
        // The same batch may already carry the first cards (X's mount and a
        // hover can land in one synchronous JS turn). Those nodes were
        // delivered to the root watcher, not to inner, so replay them here;
        // openCard's `seen` set makes a double notification harmless.
        // handleRecords also processes removals, so a card that closed in
        // the same batch releases its entry instead of leaking.
        handleRecords(records);
      }
    });
    rootWatcher.observe(doc, { childList: true, subtree: true });

    // FALLBACK: Some Firefox/X.com environments dont fire MutationObserver
    // # when #layers is added lazily. Poll every 200ms as a reliable safety net.
    // After 3 seconds (15 attempts) of polling without success, we keep the
    // document-level observer active instead of continuing to poll.
    const pollMaxAttempts = 15; // 3 seconds at 200ms
    let pollAttempts = 0;

    const pollHandler = () => {
      watchPortal();
      pollAttempts += 1;
      const checkedRoot = doc.querySelector(SELECTORS.layers);
      if (checkedRoot && !inner) {
        rootWatcher.disconnect();
        rootWatcher = null;
        consoleLike.info?.(
          "ragebait: #layers mounted (poll) — hovercard observer active",
        );
        inner = watchLayers(checkedRoot);
      }
      // Root found by either watcher, or budget spent: stop polling.
      if (checkedRoot || pollAttempts >= pollMaxAttempts) stopPoll();
    };

    pollInterval = setInterval(pollHandler, 200);
  }

  // Body may already exist (classic root present at boot): install now.
  // Otherwise the root watcher / poll above install it when body appears.
  watchPortal();

  /**
   * Put the line inside the card. Classic: after the 3rd parent of the
   * following anchor (CP4T point), exactly as before. Portal: after the
   * name/handle block (right under `@handle`, above the bio); fallbacks in
   * order -- append to that block's parent, after the 3rd parent of the
   * `/following` link (after Following/Followers, still padded), append to
   * the card's inner wrapper. False means "render nothing here".
   */
  function insertLine(card, anchor, line) {
    if (card.matches?.(SELECTORS.hoverCard)) {
      const insertionPoint = anchor?.parentElement?.parentElement
        ?.parentElement;
      if (
        !insertionPoint ||
        typeof insertionPoint.insertAdjacentElement !== "function" ||
        insertionPoint.nextElementSibling?.classList.contains(LINE_CLASS)
      ) {
        // Shallower DOM than the pattern expects, or already rendered here.
        // Silent either way: nothing diagnosis-worthy, nothing broken.
        return false;
      }
      insertionPoint.insertAdjacentElement("afterend", line);
      return true;
    }

    if (card.querySelector?.(`.${LINE_CLASS}`)) return false;
    const block = findNameHandleBlock(card);
    if (
      block?.parentElement &&
      typeof block.insertAdjacentElement === "function"
    ) {
      block.insertAdjacentElement("afterend", line);
      return true;
    }
    if (
      block?.parentElement &&
      typeof block.parentElement.appendChild === "function"
    ) {
      block.parentElement.appendChild(line);
      return true;
    }
    const following = anchor ?? card.querySelector?.(SELECTORS.followingLink);
    const thirdParent = following?.parentElement?.parentElement
      ?.parentElement;
    if (
      thirdParent &&
      card.contains(thirdParent) &&
      typeof thirdParent.insertAdjacentElement === "function" &&
      !thirdParent.nextElementSibling?.classList.contains(LINE_CLASS)
    ) {
      thirdParent.insertAdjacentElement("afterend", line);
      return true;
    }
    const wrapper = card.firstElementChild;
    const host = wrapper && typeof wrapper.appendChild === "function"
      ? wrapper
      : card;
    if (typeof host?.appendChild !== "function") return false;
    host.appendChild(line);
    return true;
  }

  function openCard(card) {
    if (seen.has(card)) return;
    seen.add(card);

    waitForCard(
      card,
      (anchor) => {
        // Handle order: the `/following` link first (both apps still carry
        // it), then the portal card's own avatar alt / `@handle` text. One
        // warning covers every miss: reaching here means the card already
        // hydrated (avatar present), so it IS an account card and a missing
        // handle means our selectors rotted -- exactly the case that must
        // be diagnosable from the console.
        const handle = extractScreenName(anchor?.pathname) ??
          handleFromCard(card);
        if (!handle) {
          consoleLike.warn(
            "ragebait: hovercard has no usable handle link; skipping",
          );
          return;
        }

        const line = createLine(doc, handle);
        if (!insertLine(card, anchor, line)) return;
        const entry = {
          handle,
          line,
          card,
          // Page-side bookkeeping for the in-flight request: aborted when the
          // card leaves the DOM, which also emits the rb:score-cancel that
          // releases the background's dedupe entry (Review Focus #2).
          controller: new AbortController(),
        };
        cards.set(handle.toLowerCase(), entry);
        consoleLike.info?.(`ragebait: requesting score for @${handle}`);
        // The live flow: a rendered line is a requested score. Refused
        // (token-less, malformed) sends keep the line on "analyzing…"; the
        // background dedupes repeat requests for the same handle.
        // Diagnosability: a refused send must say so -- a silent false here
        // presents exactly as "Extension hangs, no request, no log".
        if (bridge.sendScoreRequest(handle) === false) {
          consoleLike.warn(
            `ragebait: score request NOT sent for @${handle} (session token missing?)`,
          );
        }
      },
      () => {
        consoleLike.warn(
          `ragebait: avatar hydration timed out after ${AVATAR_TIMEOUT_MS}ms; card skipped`,
        );
      },
    );
  }

  return {
    cards,
    dispose: () => {
      disposed = true;
      for (const timer of cancelTimers) clearTimeout(timer);
      cancelTimers.clear();
      inner?.disconnect();
      portalWatcher?.disconnect();
      rootWatcher?.disconnect();
      stopPoll();
      doc.removeEventListener("click", onDocumentClick);
    },
  };
}
