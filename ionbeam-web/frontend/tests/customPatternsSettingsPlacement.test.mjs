import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("match accuracy and milling registration controls stay inside Saved Patterns expandable body", () => {
  const source = readFileSync(new URL("../src/components/CustomPatternsCard.tsx", import.meta.url), "utf8");
  const savedPatterns = source.slice(source.indexOf('<section className="custom-pattern-tiles-section"'));
  const expandableBodyStart = savedPatterns.indexOf("<div className=\"custom-pattern-tiles-settings\">");
  const expandableBodyEnd = savedPatterns.indexOf("</div>}", expandableBodyStart);

  assert.notEqual(expandableBodyStart, -1, "Saved Patterns has an expandable settings body");
  assert.notEqual(expandableBodyEnd, -1, "Saved Patterns settings body is closed");
  const settingsBody = savedPatterns.slice(expandableBodyStart, expandableBodyEnd);
  assert.match(settingsBody, /custom-pattern-match-threshold/, "match accuracy slider belongs to the expandable body");
  assert.match(settingsBody, /\{registrationPanel\}/, "milling registration controls belong to the expandable body");
});
