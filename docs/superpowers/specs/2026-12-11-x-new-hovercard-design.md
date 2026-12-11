# X new hovercard placement — design

Date: 2026-12-11. Approved by user (dual adapter + sample DOM supplied).

## Intent

X rolls out a rebuilt web app. The classic app keeps
`[data-testid="HoverCard"]` in `#layers`. The new app has no `data-testid`
hooks. Its profile card is a Base UI portal card. The band line must render
inside both cards, during the long A/B rollout.

Evidence: user-supplied card `outerHTML` (2026-12-11) and
x-account-location-device issue #85 (live new app, 2026-11-08).

## New card structure (from sample, classes removed)

```
div[data-side][data-open]                 card root, in [data-base-ui-portal]
└ flex-col wrapper
  ├ banner div (img alt="<Name> profile banner")
  └ content column (px-4 pb-4, gap-3)
    ├ column (gap-4)
    │ ├ row: avatar a[/handle] > img[alt="@handle"], Message/Follow buttons
    │ └ name/handle block
    │    ├ span > a[/handle] > [dir=auto] display name
    │    └ span > a[/handle] (tabindex=-1) > span[dir=ltr] "@handle"
    ├ bio div [dir=auto]
    ├ followers column: a[/handle/following], a[/handle/verified_followers]
    └ Profile Summary button
```

## Design

- Classic path unchanged: `#layers` → `[data-testid="HoverCard"]` → avatar
  wait → handle from `/following` link → insert after 3rd parent of anchor.
- New path: card = `[data-side]` inside `[data-base-ui-portal]`
  (`SELECTORS.portalCard`). Accept only profile cards: an
  `img[alt^="@"]` with a valid handle AND (a `/following` link OR an
  `@handle` link). Other Base UI popovers (menus, tooltips) are ignored.
- Hydration signal: classic avatar container OR portal avatar image
  `img[alt^="@"]` (`SELECTORS.avatarImage`).
- Handle order: `/following` pathname (still present in new card), avatar
  `alt` text, `@handle` link text. First match wins.
- Insertion (new path), first that works:
  1. After the name/handle block. Block = smallest ancestor of the
     `@handle` link that also contains the display-name link
     (`a[/handle]` with non-`@` text). No Tailwind classes in selectors.
  2. Append to that block's parent.
  3. After the 3rd parent of the `/following` link, if inside the card
     (lands after Following/Followers, inside the padded column).
  4. Append to the card's inner wrapper (or the card root).
- Watching: keep the `#layers` watcher. Add a portal watcher on
  `doc.body` (childList + subtree), gated to records at/inside
  `[data-base-ui-portal]`, plus a scan of existing portal cards when the
  watcher installs. Same rules as classic: `seen` dedupe, cancel on
  removal, dispose disconnects all watchers.
- CSS: `.ragebait-line { align-self: flex-start }` so the pill does not
  stretch in the new flex column. No effect in block layout.
- Registry: `SELECTORS` gains `portal`, `portalCard`, `avatarImage` in
  `src/page/hovercard.js`; mirrored in `worker/src/config.js` (worker
  `/config` serves the same keys). Exact-key tests updated in both suites.

## Non-goals

No scoring, backend, render-state, or trust-boundary changes. Classic
insertion point untouched.

## Verification

New jsdom fixtures shaped like the sample (semantic attributes only):
band after name/handle block and before bio; handle from `alt` when no
`/following` link; cancel on removal; non-profile portal popover ignored;
fallback insertion renders. Classic tests stay green. Gate: `npm run check`.
Live verification on the user's new-UI browser after build.
