import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { GitHub, GitHubError } from "../../src/github.js";

/** @type {{ status?: number, headers?: Record<string, string>, body?: unknown }[]} */
let answers = [];
/** @type {string[]} */
let requests = [];
const server = createServer((request, response) => {
  requests.push(`${request.method} ${request.url}`);
  const { status = 200, headers = {}, body = {} } = answers.shift() ?? { status: 418 };
  response.writeHead(status, headers).end(typeof body === "string" ? body : JSON.stringify(body));
});
/** @type {GitHub} */
let github;

before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(null)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  github = new GitHub({
    token: "t",
    repository: "owner/repo",
    apiUrl: `http://127.0.0.1:${port}`,
    graphqlUrl: `http://127.0.0.1:${port}/graphql`,
  });
  github.retryDelay = 1;
});
after(() => server.close());
beforeEach(() => {
  answers = [];
  requests = [];
});

describe("a request", () => {
  it("is tried again when GitHub fails or limits it", async () => {
    answers = [
      { status: 502, body: "<html>" },
      { status: 403, body: { message: "You have exceeded a secondary rate limit" } },
      { body: { number: 1 } },
    ];
    assert.deepEqual(await github.getPull(1), { number: 1 });
    assert.equal(requests.length, 3);
  });

  it("is not tried again when GitHub refuses it", async () => {
    answers = [
      {
        status: 422,
        body: { message: "Validation Failed", errors: [{ message: "No commits" }, "Other"] },
      },
    ];
    await assert.rejects(
      github.getPull(1),
      (error) =>
        error instanceof GitHubError &&
        error.status === 422 &&
        error.message === "Validation Failed: No commits: Other",
    );
    assert.equal(requests.length, 1);
  });

  it("reads every page", async () => {
    answers = [{ body: Array(100).fill({ id: 1 }) }, { body: [{ id: 2 }] }];
    assert.equal((await github.listComments(1)).length, 101);
    assert.deepEqual(requests[1], "GET /repos/owner/repo/issues/1/comments?per_page=100&page=2");
  });
});

describe("a branch name", () => {
  it("is escaped, and matched whole", async () => {
    answers = [{ body: { ref: "refs/heads/stable/#3?.1" } }, { status: 404 }];
    assert.equal(await github.branchExists("stable/#3?.1"), true);
    assert.equal(await github.branchExists("missing"), false);
    assert.equal(requests[0], "GET /repos/owner/repo/git/ref/heads/stable/%233%3F.1");
  });
});

describe("the pull requests from a branch", () => {
  it("leave out a fork's", async () => {
    const base = { repo: { full_name: "owner/repo" } };
    const own = { number: 1, base, head: { ref: "b", repo: { full_name: "owner/repo" } } };
    const fork = { number: 2, base, head: { ref: "b", repo: { full_name: "owner/fork" } } };
    const deleted = { number: 3, base, head: { ref: "b", repo: null } };
    answers = [{ body: [own, fork, deleted] }];
    assert.deepEqual(await github.listPullsFrom("b"), [own]);
  });
});

describe("the right to push", () => {
  const user = { login: "someone", id: 1 };
  for (const [name, answer, expected] of /** @type {const} */ ([
    ["an admin", { body: { permission: "admin", user } }, true],
    ["a writer", { body: { permission: "write", user } }, true],
    ["a reader", { body: { permission: "read", user } }, false],
    ["an app", { body: { permission: "none", user } }, false],
    [
      "another account under the same login",
      { body: { permission: "admin", user: { id: 2 } } },
      false,
    ],
    ["an account GitHub does not know", { status: 404 }, false],
  ])) {
    it(`is ${expected ? "" : "not "}given to ${name}`, async () => {
      answers = [answer];
      assert.equal(await github.canWrite(user), expected);
    });
  }
});
