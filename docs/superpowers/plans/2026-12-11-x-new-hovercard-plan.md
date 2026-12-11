# X New Hovercard Placement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native, chosen by user approval "Approve and build").

**Goal:** Render the ragebait band line inside the new X (Base UI portal) profile hovercard, beside the classic `#layers` hovercard.

**Architecture:** Dual adapter in `src/page/hovercard.js`: classic path untouched; new portal path detects `[data-side]` cards in `[data-base-ui-portal]`, validates profile-card shape, reads handle from `/following` link / avatar alt / `@handle` text, inserts after the name/handle block with ordered fallbacks. A gated `doc.body` watcher feeds portal cards into the same open/cancel/dedupe machinery.

**Tech Stack:** Vanilla JS ES modules, jsdom tests (`node --test`), deno lint/fmt, esbuild, web-ext gate (`npm run check`).

**Spec:** `docs/superpowers/specs/2026-12-11-x-new-hovercard-design.md`

## Global Constraints

- No Tailwind/X utility classes in selectors — semantic attributes, structure, href, text only.
- `src/shared/security.js` must never be bundled into page.js; page world only requests scores.
- Line built only via `render.js` `createLineElement`/`applyState`; no innerHTML.
- Selector miss renders nothing, warns at most once, never breaks the page.
- Deno fmt style; `npm run check` is the final gate (needs prior build for two suites — `check` builds first).

## Review Focus

- Portal watcher fires on every body mutation → gate to records at/inside `[data-base-ui-portal]`; test proves non-profile popovers render nothing and warn nothing.
- Card added before watcher installs (boot race) → scan existing portal cards on install; test covers card appended after boot flush.
- Duplicate render when both watchers see the same card → `seen` WeakSet; test re-adds portal card, asserts one line.
- Removal of portal wrapper vs card node → `releaseRemoved` covers both via `contains`; test removes portal root, asserts exactly one cancel.
- Handle from hostile/odd alt text (`@bad handle`, `@a/b`) → strict regex `^@([A-Za-z0-9_]{1,15})$`; unit test on exported extractor.

---

### Task 1: Portal card detection, handle, insertion (RED → GREEN)

**Files:**
- Test: `tests/page/hovercard.test.js` (new portal fixture tests; SELECTORS keys)
- Modify: `src/page/hovercard.js`, `worker/src/config.js`, `worker/tests/config.test.js`, `src/brand/brand.css`

**Interfaces:**
- Produces: `SELECTORS.portal = "[data-base-ui-portal]"`, `SELECTORS.portalCard = "[data-base-ui-portal] [data-side]"`, `SELECTORS.avatarImage = 'img[alt^="@"]'`; exported `extractHandleFromAlt(alt) -> string|null`; `createHovercardObserver` also opens portal cards.

- [ ] Step 1: Write failing tests — portal fixture (sample-shaped, no classes): line is `nameBlock.nextElementSibling`, bio follows line, request spy gets handle; default-wait (pretendToBeVisual) portal render; handle-from-alt with no `/following` link; fallback insertion (no name/handle block) still renders inside card; non-profile `[data-side]` popover ignored with zero warns; re-add no duplicates; remove portal → one cancel. Unit: `extractHandleFromAlt`.
- [ ] Step 2: Run `node --test tests/page/hovercard.test.js` — expect FAIL (no portal render).
- [ ] Step 3: Implement in `hovercard.js`: selectors; `isProfilePortalCard`, `extractHandleFromCard`, `findNameHandleBlock`; generalized `defaultWaitForCard` hydration (avatar container OR avatar image); `openCard` branches classic vs portal insertion with fallback chain; gated body portal watcher + boot scan + dispose. Mirror selectors in `worker/src/config.js`. Add `align-self: flex-start` to `.ragebait-line` in `brand.css:53`.
- [ ] Step 4: Run hovercard + worker config tests — expect PASS.
- [ ] Step 5: Run `npm run check` — expect all gates PASS.

Commit only when user asks (repo convention: user commits).
