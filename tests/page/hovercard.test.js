import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import {
  CANCEL_GRACE_MS,
  createHovercardObserver,
  extractHandleFromAlt,
  extractScreenName,
  PAGE_SCORE_RESPONSE_TYPE,
  SELECTORS,
} from "../../src/page/hovercard.js";
import { bootPage } from "../../src/page/index.js";
import { SCORE_RESPONSE_TYPE } from "../../src/shared/messaging.js";

const ORIGIN = "https://x.com";

function makeDoc(bodyHtml) {
  // Production shape: the content script injects #ragebait-config before
  // page.js boots, so fixture docs carry a token unless a test removes it.
  const tag = `<script id="ragebait-config" type="application/json">` +
    `{"token":"test-token","config":{}}</script>`;
  return new JSDOM(
    `<!doctype html><html><body>${tag}${bodyHtml}</body></html>`,
    {
      url: ORIGIN,
    },
  ).window.document;
}

/** Flush jsdom's MutationObserver microtask queue. */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * A hovercard with enough nesting that the following anchor has three parents
 * (the CP4T insertion point is the 3rd parent, afterend).
 */
const CARD_HTML = `
  <div>
    <div>
      <div data-testid="UserAvatar-Container"><div></div></div>
      <div>
        <div>
          <div><a href="/jack/following">jack</a></div>
        </div>
      </div>
    </div>
  </div>`.trim();

function cardHtml(inner = CARD_HTML) {
  return `<div data-testid="HoverCard">${inner}</div>`;
}

/** Capture console.warn calls without printing them. */
function warnCollector() {
  const warns = [];
  return { warns, warn: (...args) => warns.push(args), info: () => {} };
}

/** Replace the interval timers so a test can prove the fallback poll stops. */
function spyIntervals() {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const live = new Set();
  const cleared = [];
  globalThis.setInterval = (fn, ms, ...args) => {
    const id = realSet(fn, ms, ...args);
    live.add(id);
    return id;
  };
  globalThis.clearInterval = (id) => {
    cleared.push(id);
    live.delete(id);
    return realClear(id);
  };
  return {
    live,
    cleared,
    restore() {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
      for (const id of live) realClear(id);
      live.clear();
    },
  };
}

// --- extractScreenName --------------------------------------------------------

test("hovercard: extractScreenName reads the handle out of the path", () => {
  assert.equal(extractScreenName("/jack/following"), "jack");
});

test("hovercard: extractScreenName rejects a path with no handle", () => {
  assert.equal(extractScreenName("/following"), null);
});

test("hovercard: extractScreenName returns null for a non-string", () => {
  assert.equal(extractScreenName(null), null);
  assert.equal(extractScreenName(undefined), null);
});

test("hovercard: extractScreenName rejects a multi-segment path", () => {
  assert.equal(extractScreenName("/a/b/following"), null);
});

test("hovercard: extractScreenName preserves case (normalisation is the gate's job)", () => {
  assert.equal(extractScreenName("/Jack/following"), "Jack");
});

// --- SELECTORS ----------------------------------------------------------------

test("hovercard: SELECTORS holds exactly the documented keys", () => {
  assert.deepEqual(Object.keys(SELECTORS).sort(), [
    "avatarContainer",
    "avatarImage",
    "followingLink",
    "hoverCard",
    "layers",
    "portal",
    "portalCard",
  ]);
  for (const value of Object.values(SELECTORS)) {
    assert.equal(typeof value, "string");
    assert.ok(value.length > 0);
  }
});

// --- selector miss ------------------------------------------------------------

test("hovercard: a missing layers root warns once and never breaks", () => {
  const doc = makeDoc("<main></main>");
  const { warns, warn } = warnCollector();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
  });
  assert.equal(warns.length, 1);
  assert.doesNotThrow(() => observer.dispose());
});

test("hovercard: the observer wakes up when #layers mounts after boot", async () => {
  // Production timing: page.js is injected at document_start, but X mounts
  // #layers much later. The observer must wait for the root instead of
  // permanently giving up ("not watching" is only for a crippling case).
  const doc = makeDoc("<main></main>");
  const { warns, warn } = warnCollector();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
  });
  assert.equal(warns.length, 1); // one boot note, no more later
  assert.equal(observer.cards.size, 0);

  // The react root mounts, then a card is hovered.
  const layers = doc.createElement("div");
  layers.id = "layers";
  doc.body.appendChild(layers);
  layers.appendChild(doc.createElement("div")).innerHTML = cardHtml();
  await flush();

  assert.equal(observer.cards.size, 1, "expected the card to be picked up");
  const line = doc.querySelector(".ragebait-line");
  assert.ok(line, "expected the analyzing line to render");
  assert.equal(warns.length, 1, "recovery must not warn again");
  assert.doesNotThrow(() => observer.dispose());
});

// --- fallback poll ------------------------------------------------------------

test("hovercard: mounting #layers stops the fallback poll immediately", async () => {
  const doc = makeDoc("<main></main>");
  const timers = spyIntervals();
  try {
    const observer = createHovercardObserver({
      document: doc,
      consoleLike: { warn: () => {}, info: () => {} },
    });
    assert.equal(
      timers.live.size,
      1,
      "poll is armed while #layers is missing",
    );

    const layers = doc.createElement("div");
    layers.id = "layers";
    doc.body.appendChild(layers);
    // The MutationObserver path, long before the 200ms poll tick.
    await flush();

    assert.equal(
      timers.live.size,
      0,
      "the poll must stop as soon as the observer finds #layers",
    );
    assert.equal(timers.cleared.length, 1, "cleared exactly once");
    assert.doesNotThrow(() => observer.dispose());
  } finally {
    timers.restore();
  }
});

test("hovercard: dispose stops the fallback poll when #layers never mounts", () => {
  const doc = makeDoc("<main></main>");
  const timers = spyIntervals();
  try {
    const observer = createHovercardObserver({
      document: doc,
      consoleLike: { warn: () => {}, info: () => {} },
    });
    assert.equal(timers.live.size, 1);

    observer.dispose();

    assert.equal(timers.live.size, 0, "dispose must not leak the poll timer");
  } finally {
    timers.restore();
  }
});

// --- card open ----------------------------------------------------------------

test("hovercard: an opening card renders the analyzing line at the CP4T point", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const layers = doc.querySelector("#layers");
  const { warns, warn } = warnCollector();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    // Immediate stand-in for the rAF avatar poll: hand back the link.
    waitForCard: (card, done) =>
      done(card.querySelector(SELECTORS.followingLink)),
  });

  layers.appendChild(doc.createElement("div")).innerHTML = cardHtml();
  await flush();

  const anchor = doc.querySelector(SELECTORS.followingLink);
  const insertionPoint = anchor.parentElement.parentElement.parentElement;
  const line = insertionPoint.nextElementSibling;
  assert.ok(line, "no line was inserted after the 3rd parent");
  assert.match(line.className, /ragebait-line/);
  assert.match(line.textContent, /analyzing/);
  assert.equal(line.getAttribute("data-ragebait-handle"), "jack");
  assert.equal(warns.length, 0);

  observer.dispose();
});

test("hovercard: a card without the following link warns once and renders nothing", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const layers = doc.querySelector("#layers");
  const { warns, warn } = warnCollector();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    waitForCard: (card, done) =>
      done(card.querySelector(SELECTORS.followingLink)),
  });

  layers.appendChild(doc.createElement("div")).innerHTML = cardHtml(
    "<div><div><div>no link here</div></div></div>",
  );
  await flush();

  assert.equal(doc.querySelectorAll(".ragebait-line").length, 0);
  assert.equal(warns.length, 1);

  observer.dispose();
});

test("hovercard: re-adding the same card does not render twice", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const layers = doc.querySelector("#layers");
  const { warns, warn } = warnCollector();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    waitForCard: (card, done) =>
      done(card.querySelector(SELECTORS.followingLink)),
  });

  const card = doc.createElement("div");
  card.innerHTML = cardHtml();
  layers.appendChild(card);
  await flush();

  // X can detach and re-attach the same card node; the childList observer
  // fires again, and the seen-guard must stop a second line.
  layers.removeChild(card);
  layers.appendChild(card);
  await flush();

  assert.equal(doc.querySelectorAll(".ragebait-line").length, 1);
  assert.equal(warns.length, 0);

  observer.dispose();
});

test("hovercard: an avatar-wait timeout warns and renders nothing", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const layers = doc.querySelector("#layers");
  const { warns, warn } = warnCollector();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    waitForCard: (_card, _done, onTimeout) => onTimeout(),
  });

  layers.appendChild(doc.createElement("div")).innerHTML = cardHtml();
  await flush();

  assert.equal(doc.querySelectorAll(".ragebait-line").length, 0);
  assert.equal(warns.length, 1);
  assert.match(warns[0][0], /timed out/);

  observer.dispose();
});

test("hovercard: the default avatar wait renders without any injection", async () => {
  // The production path: no waitForCard stub, real requestAnimationFrame.
  const doc = new JSDOM(
    `<!doctype html><html><body>` +
      `<script id="ragebait-config" type="application/json">` +
      `{"token":"test-token","config":{}}</script>` +
      `<div id="layers"></div></body></html>`,
    { url: ORIGIN, pretendToBeVisual: true },
  ).window.document;
  const layers = doc.querySelector("#layers");
  const { warns, warn } = warnCollector();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
  });

  layers.appendChild(doc.createElement("div")).innerHTML = cardHtml();
  await flush();

  assert.match(doc.querySelector(".ragebait-line").textContent, /analyzing/);
  assert.equal(warns.length, 0);

  observer.dispose();
});

// --- response routing (the seam Task 7 completes) ------------------------------

test("hovercard: bootPage routes a score response to the open line", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const win = doc.defaultView;
  const { warns, warn } = warnCollector();

  bootPage({
    document: doc,
    win,
    consoleLike: { warn },
    waitForCard: (card, done) =>
      done(card.querySelector(SELECTORS.followingLink)),
  });

  const layers = doc.querySelector("#layers");
  layers.appendChild(doc.createElement("div")).innerHTML = cardHtml();
  await flush();

  const line = doc.querySelector(".ragebait-line");
  assert.match(line.textContent, /analyzing/);

  win.postMessage({
    // The type comes from the extension-world bridge; if the page-side
    // literal drifts from it, this test fails.
    type: SCORE_RESPONSE_TYPE,
    handle: "jack",
    result: { state: "result", band: "high", percent: null },
  }, "*");
  await flush();

  const updated = doc.querySelector(".ragebait-line");
  assert.match(updated.textContent, /RAGEBAIT: High/);
  assert.match(updated.textContent, /estimated/);
  assert.equal(warns.length, 0);
});

test("hovercard: the page response literal matches the extension-world bridge", () => {
  assert.equal(PAGE_SCORE_RESPONSE_TYPE, SCORE_RESPONSE_TYPE);
});

test("hovercard: a response for an unknown handle is ignored", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const win = doc.defaultView;
  const { warns, warn } = warnCollector();

  bootPage({
    document: doc,
    win,
    consoleLike: { warn },
    waitForCard: (card, done) =>
      done(card.querySelector(SELECTORS.followingLink)),
  });

  win.postMessage({
    type: SCORE_RESPONSE_TYPE,
    handle: "someone-else",
    result: { state: "result", band: "low", percent: 10 },
  }, "*");
  await flush();

  assert.equal(doc.querySelectorAll(".ragebait-line").length, 0);
  assert.equal(warns.length, 0);
});

test("hovercard: bootPage works without the config tag (render needs no token)", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  doc.getElementById("ragebait-config").remove();
  const { warns, warn } = warnCollector();

  bootPage({
    document: doc,
    win: doc.defaultView,
    consoleLike: { warn },
    waitForCard: (card, done) =>
      done(card.querySelector(SELECTORS.followingLink)),
  });

  const layers = doc.querySelector("#layers");
  layers.appendChild(doc.createElement("div")).innerHTML = cardHtml();
  await flush();

  assert.match(doc.querySelector(".ragebait-line").textContent, /analyzing/);
  // No token: the send is refused, and the refusal must be diagnosable --
  // a silent refusal reads as "hangs, no request, no log" in the wild.
  assert.equal(warns.length, 1);
  assert.match(String(warns[0]), /score request NOT sent/);
});

// --- new X app: Base UI portal card -------------------------------------------
//
// Fixture shaped like the live rebuilt app (user outerHTML, 2026-12-11),
// stripped of utility classes: only semantic attributes survive -- exactly
// what the new-path selectors may rely on.

function portalCardHtml({
  handle = "jack",
  following = true,
  nameBlock = true,
} = {}) {
  const followers = following
    ? `<a href="/${handle}/following"><div><span>3</span> <span>Following</span></div></a>`
    : "";
  const name = nameBlock
    ? `<div>
        <span><a href="/${handle}"><div dir="auto">Jack</div></a></span>
        <span><a tabindex="-1" href="/${handle}"><span dir="ltr">@${handle}</span></a></span>
      </div>`
    : "";
  return `<div data-base-ui-portal="">
    <div data-open="" data-side="right" data-align="center" tabindex="-1">
      <div>
        <div><img alt="Jack profile banner" src="https://pbs.twimg.com/banner.jpg"></div>
        <div>
          <div>
            <div>
              <a href="/${handle}"><div><img alt="@${handle}" src="https://pbs.twimg.com/avatar.jpg"></div></a>
              <div><button aria-label="Follow @${handle}">Follow</button></div>
            </div>
            ${name}
          </div>
          <div dir="auto">bio text</div>
          <div>
            <div>${followers}</div>
            <div></div>
          </div>
          <button>Profile Summary</button>
        </div>
      </div>
    </div>
  </div>`;
}

function sendSpies() {
  const requests = [];
  const cancels = [];
  return {
    requests,
    cancels,
    messaging: {
      sendScoreRequest: (h) => requests.push(h),
      sendRefresh: () => {},
      sendCancel: (h) => cancels.push(h),
    },
  };
}

const followingStub = (card, done) =>
  done(card.querySelector(SELECTORS.followingLink));

test("hovercard: extractHandleFromAlt reads only a clean @handle alt", () => {
  assert.equal(extractHandleFromAlt("@jack"), "jack");
  assert.equal(extractHandleFromAlt("@Jack_1"), "Jack_1");
  assert.equal(extractHandleFromAlt("jack"), null);
  assert.equal(extractHandleFromAlt("@bad handle"), null);
  assert.equal(extractHandleFromAlt("@toolonghandle12345"), null);
  assert.equal(extractHandleFromAlt(""), null);
  assert.equal(extractHandleFromAlt(null), null);
  assert.equal(extractHandleFromAlt(undefined), null);
});

test("hovercard: a portal card renders the line after the name/handle block", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const { warns, warn } = warnCollector();
  const spies = sendSpies();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    waitForCard: followingStub,
    messaging: spies.messaging,
  });

  doc.body.insertAdjacentHTML("beforeend", portalCardHtml());
  await flush();

  const handleLink = [...doc.querySelectorAll("a")].find((a) =>
    a.textContent.trim() === "@jack"
  );
  assert.ok(handleLink, "fixture handle link missing");
  const nameBlock = handleLink.parentElement.parentElement;
  const line = nameBlock.nextElementSibling;
  assert.ok(line, "no line after the name/handle block");
  assert.match(line.className, /ragebait-line/);
  assert.match(line.textContent, /analyzing/);
  assert.equal(line.getAttribute("data-ragebait-handle"), "jack");
  // The line sits inside the name column, and the bio follows it in
  // document order (the bio is the column's sibling in the real card).
  assert.ok(nameBlock.parentElement.contains(line));
  const bio = [...doc.querySelectorAll("div")].find((el) =>
    el.textContent.trim() === "bio text"
  );
  assert.ok(
    line.compareDocumentPosition(bio) &
      doc.defaultView.Node.DOCUMENT_POSITION_FOLLOWING,
    "bio must follow the line",
  );
  assert.deepEqual(spies.requests, ["jack"]);
  assert.equal(warns.length, 0);

  observer.dispose();
});

test("hovercard: a portal card renders with the default avatar wait", async () => {
  const doc = new JSDOM(
    `<!doctype html><html><body><div id="layers"></div></body></html>`,
    { url: ORIGIN, pretendToBeVisual: true },
  ).window.document;
  const { warns, warn } = warnCollector();
  const spies = sendSpies();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    messaging: spies.messaging,
  });

  doc.body.insertAdjacentHTML("beforeend", portalCardHtml());
  await flush();
  await flush();

  assert.match(doc.querySelector(".ragebait-line").textContent, /analyzing/);
  assert.deepEqual(spies.requests, ["jack"]);
  assert.equal(warns.length, 0);

  observer.dispose();
});

test("hovercard: a portal card without /following takes the handle from the avatar alt", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const { warns, warn } = warnCollector();
  const spies = sendSpies();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    waitForCard: (_card, done) => done(null),
    messaging: spies.messaging,
  });

  doc.body.insertAdjacentHTML(
    "beforeend",
    portalCardHtml({ following: false }),
  );
  await flush();

  assert.match(doc.querySelector(".ragebait-line").textContent, /analyzing/);
  assert.deepEqual(spies.requests, ["jack"]);
  assert.equal(warns.length, 0);

  observer.dispose();
});

test("hovercard: a portal card with no name/handle block still renders inside the card", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const { warns, warn } = warnCollector();
  const spies = sendSpies();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    waitForCard: followingStub,
    messaging: spies.messaging,
  });

  doc.body.insertAdjacentHTML(
    "beforeend",
    portalCardHtml({ nameBlock: false }),
  );
  await flush();

  const card = doc.querySelector("[data-side]");
  const line = doc.querySelector(".ragebait-line");
  assert.ok(line, "expected a rendered line");
  assert.ok(card.contains(line), "line must be inside the card");
  assert.deepEqual(spies.requests, ["jack"]);
  assert.equal(warns.length, 0);

  observer.dispose();
});

test("hovercard: a non-profile portal popover renders nothing and warns nothing", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const { warns, warn } = warnCollector();
  const spies = sendSpies();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    waitForCard: followingStub,
    messaging: spies.messaging,
  });

  doc.body.insertAdjacentHTML(
    "beforeend",
    `<div data-base-ui-portal=""><div data-side="bottom"><button>Menu</button></div></div>`,
  );
  await flush();

  assert.equal(doc.querySelectorAll(".ragebait-line").length, 0);
  assert.deepEqual(spies.requests, []);
  assert.equal(warns.length, 0);

  observer.dispose();
});

test("hovercard: removing the portal cancels its score request exactly once", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const { warn } = warnCollector();
  const spies = sendSpies();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    waitForCard: followingStub,
    messaging: spies.messaging,
  });

  doc.body.insertAdjacentHTML("beforeend", portalCardHtml());
  await flush();
  assert.deepEqual(spies.requests, ["jack"]);

  doc.querySelector("[data-base-ui-portal]").remove();
  await flush();
  // Cancel waits out the grace period (card-node churn on hover).
  assert.deepEqual(spies.cancels, []);
  await new Promise((r) => setTimeout(r, CANCEL_GRACE_MS + 50));

  assert.deepEqual(spies.cancels, ["jack"]);

  observer.dispose();
});

test("hovercard: re-adding the same portal card does not render twice", async () => {
  const doc = makeDoc(`<div id="layers"></div>`);
  const { warns, warn } = warnCollector();
  const spies = sendSpies();

  const observer = createHovercardObserver({
    document: doc,
    consoleLike: { warn },
    waitForCard: followingStub,
    messaging: spies.messaging,
  });

  doc.body.insertAdjacentHTML("beforeend", portalCardHtml());
  await flush();

  const portal = doc.querySelector("[data-base-ui-portal]");
  portal.remove();
  doc.body.appendChild(portal);
  await flush();

  assert.equal(doc.querySelectorAll(".ragebait-line").length, 1);
  assert.deepEqual(spies.requests, ["jack"]);
  assert.equal(warns.length, 0);

  observer.dispose();
});
