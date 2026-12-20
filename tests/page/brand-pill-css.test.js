import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

async function pillRules() {
  const css = await readFile(
    path.join(rootDir, "src/brand/brand.css"),
    "utf8",
  );
  const block = (selector) => {
    const match = css.match(
      new RegExp(`${selector.replace(".", "\\.")}\\s*\\{([^}]*)\\}`),
    );
    assert.ok(match, `brand.css must carry a ${selector} rule`);
    return match[1];
  };
  return {
    line: block(".ragebait-line"),
    meter: block(".ragebait-line-meter"),
    child: css.match(/\.ragebait-line\s*>\s*\*\s*\{([^}]*)\}/)?.[1] ?? "",
  };
}

test("brand pill: fits its container div in the new flex-column card", async () => {
  const { line, meter, child } = await pillRules();

  // The 1.0.2 fit fix capped width only. In the new app the pill is a
  // flex item, where min-width:auto floors it at min-content size and
  // max-width:100% loses -- the pill overflows its div. min-width:0 on
  // the pill and its parts, plus wrapping, let it shrink to fit.
  assert.match(line, /max-width:\s*100%/);
  assert.match(line, /min-width:\s*0/);
  assert.match(line, /flex-wrap:\s*wrap/);
  assert.match(child, /min-width:\s*0/);

  // The meter box must have a definite inline size (3 segments at
  // 0.75em plus 2 gaps at 0.1em). Without it, live sizing collapses
  // the meter box to ~0 while the segments overflow past the pill
  // border -- seen in the user's screenshot: green segment on the
  // border, grey segments floating outside the pill.
  assert.match(meter, /inline-size:\s*2\.45em/);
});
