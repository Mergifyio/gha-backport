import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";

/** @param {string} path */
const read = (path) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

for (const section of ["inputs", "outputs"]) {
  it(`the README lists the ${section} of action.yml`, () => {
    const names = (/** @type {string} */ text, /** @type {RegExp} */ pattern) =>
      [...text.matchAll(pattern)].map((match) => match[1]).sort();
    const manifest = read("action.yml").split(`\n${section}:\n`)[1].split(/\n\w/)[0];
    const title = section.replace(/^./, (letter) => letter.toUpperCase());
    const readme = read("README.md")
      .split(`\n## ${title}\n`)[1]
      .split("\n\n`")[0]
      .split("\n\nThe job")[0];
    assert.deepEqual(names(readme, /^\| `(\w+)`/gm), names(manifest, /^ {2}(\w+):$/gm));
  });
}
