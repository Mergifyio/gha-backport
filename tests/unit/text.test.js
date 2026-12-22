import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCommand } from "../../src/command.js";
import { codeBlock, codeSpan, truncate } from "../../src/markdown.js";
import { render } from "../../src/template.js";
import { inputs } from "./helpers.js";

describe("render", () => {
  it("replaces the listed variables, whatever the spaces", () => {
    assert.equal(render("{{ a }}-{{a}}-{{ b }}", ["a"], { a: "1", b: "2" }), "1-1-{{ b }}");
  });

  it("never expands a value again", () => {
    assert.equal(
      render("{{ title }}", ["title", "body"], { title: "{{ body }} $& $1", body: "secret" }),
      "{{ body }} $& $1",
    );
  });

  it("leaves an expression as text", () => {
    const template = "{{ title | upper }} {{ author.name }} {{ 7 * 7 }}";
    assert.equal(render(template, ["title", "author"], { title: "t", author: "a" }), template);
  });
});

describe("parseCommand", () => {
  const commands = ["/backport"];

  for (const [name, body, expected] of /** @type {const} */ ([
    ["one branch", "/backport stable", ["stable"]],
    ["several branches", "/backport v1  v2/x v1", ["v1", "v2/x"]],
    ["any case", "/Backport stable", ["stable"]],
    ["a line among others", "Thanks!\r\n/backport stable\r\nBye", ["stable"]],
    ["several lines", "/backport v1\n/backport v2", ["v1", "v2"]],
    ["no branch", "/backport", []],
    ["the middle of a line", "Use /backport stable", null],
    ["a longer word", "/backports stable", null],
    ["a quote", "> /backport stable", null],
    ["a code block", "```\n/backport stable\n```", null],
    ["a longer code block", "````\n```\n/backport stable\n````", null],
    ["a code block holding a fence with text", "```\n```js\n/backport stable\n```", null],
    ["after a fence closed with spaces", "```\nx\n```  \n/backport stable", ["stable"]],
    ["after inline code in three backticks", "```x```\n/backport stable", ["stable"]],
    ["indented code", "    /backport stable", null],
    ["after a code block", "```\nx\n```\n/backport stable", ["stable"]],
  ])) {
    it(`reads ${name}`, () => {
      assert.deepEqual(parseCommand(body, commands), expected);
    });
  }

  it("takes other phrases", () => {
    const body = "@some-bot  backport stable";
    assert.deepEqual(parseCommand(body, ["/bp", "@some-bot backport"]), ["stable"]);
    assert.equal(parseCommand(body, []), null);
  });
});

describe("markdown", () => {
  it("keeps untrusted text inside its span", () => {
    assert.equal(codeSpan("a\nb"), "`a b`");
    assert.equal(codeSpan("](x) `@everyone`"), "`` ](x) `@everyone` ``");
  });

  it("keeps untrusted text inside its block", () => {
    assert.equal(codeBlock("a\n```\nb\n"), "````\na\n```\nb\n````\n");
  });

  it("closes the code block it cuts", () => {
    const text = `${codeBlock("line\n".repeat(100))}end`;
    const cut = truncate(text, 100);
    assert.ok(Buffer.byteLength(cut) <= 100);
    assert.match(cut, /^```\n(line\n)+```\n\(…\)\n$/);
    assert.equal(truncate(text, 10_000), text);
    assert.equal(truncate(text, 3), "");
  });

  it("cuts between characters", () => {
    assert.match(truncate("é".repeat(100), 51), /^é+\n\(…\)\n$/);
  });
});

describe("readInputs", () => {
  it("reads the lists", () => {
    const read = inputs({
      branches: "v1 v2\nv3 v1",
      labels: "one label\nanother",
      assignees: "{{ author }}\nsomeone",
      regexes: "release/.*\nv1|v2",
    });
    assert.deepEqual(read.branches, ["v1", "v2", "v3"]);
    assert.deepEqual(read.labels, ["one label", "another"]);
    assert.deepEqual(read.assignees, ["{{ author }}", "someone"]);
    assert.ok(read.regexes[1].test("v2-next"));
    assert.ok(!read.regexes[1].test("next-v2"));
  });

  for (const [name, value] of [
    ["token", " "],
    ["pull_request", "1; id"],
    ["ignore_conflicts", "no"],
    ["merge_conflict_style", "ours"],
    ["report_mode", "slack"],
    ["regexes", "("],
    ["branches", Array.from({ length: 31 }, (_, index) => `v${index}`).join(" ")],
  ]) {
    it(`refuses a wrong ${name}`, () => {
      assert.throws(() => inputs({ [name]: value }), new RegExp(name));
    });
  }
});
