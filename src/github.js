import { setTimeout as sleep } from "node:timers/promises";

const MAX_ATTEMPTS = 5;
const MAX_RETRY_AFTER_SECONDS = 120;

export class GitHubError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** @param {{ message?: string, errors?: ({ message?: string } | string)[] }} body */
function errorMessage(body) {
  const details = (Array.isArray(body.errors) ? body.errors : [])
    .map((error) => (typeof error === "string" ? error : error.message))
    .filter(Boolean);
  return [body.message, ...details].filter(Boolean).join(": ");
}

/** @param {string} branch */
const refPath = (branch) => branch.split("/").map(encodeURIComponent).join("/");

/** The GitHub API calls the action makes, for one repository. */
export class GitHub {
  /**
   * @param {{ token: string, repository: string, apiUrl: string, graphqlUrl: string }} options
   */
  constructor({ token, repository, apiUrl, graphqlUrl }) {
    this.token = token;
    this.repository = repository;
    this.owner = repository.split("/")[0];
    this.apiUrl = apiUrl;
    this.graphqlUrl = graphqlUrl;
    /** Shortened by the tests. */
    this.retryDelay = 1000;
  }

  /**
   * @param {string} method
   * @param {string} url
   * @param {unknown} [body]
   * @returns {Promise<any>}
   */
  async request(method, url, body) {
    for (let attempt = 1; ; attempt++) {
      const last = attempt === MAX_ATTEMPTS;
      let delay = this.retryDelay * 2 ** (attempt - 1);
      try {
        const response = await fetch(url, {
          method,
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${this.token}`,
            "content-type": "application/json",
            "user-agent": "gha-backport",
            "x-github-api-version": "2022-11-28",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
        const text = await response.text();
        if (response.ok) {
          return text ? JSON.parse(text) : null;
        }
        let message = `HTTP ${response.status}`;
        try {
          message = errorMessage(JSON.parse(text)) || message;
        } catch {
          // Not JSON: a proxy's error page.
        }
        const retryAfter = Number(response.headers.get("retry-after"));
        const limited =
          response.status === 429 || (response.status === 403 && /rate limit/i.test(message));
        if (retryAfter > 0) {
          delay = Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS) * 1000;
        } else if (limited) {
          delay = Math.max(delay, 60 * this.retryDelay);
        }
        if (last || !(limited || response.status >= 500)) {
          throw new GitHubError(response.status, message);
        }
      } catch (error) {
        if (last || error instanceof GitHubError) {
          throw error;
        }
        // A network error or a timeout.
      }
      await sleep(delay);
    }
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   */
  repo(method, path, body) {
    return this.request(method, `${this.apiUrl}/repos/${this.repository}${path}`, body);
  }

  /**
   * @param {string} path
   * @param {number} [maxPages]
   * @returns {Promise<any[]>}
   */
  async list(path, maxPages = Number.POSITIVE_INFINITY) {
    const separator = path.includes("?") ? "&" : "?";
    const items = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.repo("GET", `${path}${separator}per_page=100&page=${page}`);
      items.push(...batch);
      if (batch.length < 100) {
        break;
      }
    }
    return items;
  }

  /** The account the token acts as, an app's included. */
  async viewer() {
    const { data } = await this.request("POST", this.graphqlUrl, {
      query: "{ viewer { login databaseId } }",
    });
    return { login: String(data.viewer.login), id: Number(data.viewer.databaseId) };
  }

  /** @param {number} number */
  getPull(number) {
    return this.repo("GET", `/pulls/${number}`);
  }

  /** @param {number} number */
  listPullCommits(number) {
    return this.list(`/pulls/${number}/commits`);
  }

  /** @param {string} sha */
  getCommit(sha) {
    return this.repo("GET", `/commits/${sha}`);
  }

  /**
   * @param {string} sha
   * @param {string} descendant
   * @returns {Promise<boolean>}
   */
  async isAncestor(sha, descendant) {
    const comparison = await this.repo("GET", `/compare/${descendant}...${sha}?per_page=1`);
    return comparison.ahead_by === 0;
  }

  /** @param {string} sha */
  listPullsOfCommit(sha) {
    return this.list(`/commits/${sha}/pulls`);
  }

  /**
   * @param {string} branch
   * @returns {Promise<boolean>}
   */
  async branchExists(branch) {
    try {
      const ref = await this.repo("GET", `/git/ref/heads/${refPath(branch)}`);
      return ref.ref === `refs/heads/${branch}`;
    } catch (error) {
      if (error instanceof GitHubError && [404, 409, 422].includes(error.status)) {
        return false;
      }
      throw error;
    }
  }

  /** @param {number} max */
  async listBranches(max) {
    // One page more than the maximum tells whether it is exceeded.
    const branches = await this.list("/branches", Math.ceil(max / 100) + 1);
    return branches.map((branch) => String(branch.name));
  }

  /** @param {string} branch */
  async deleteBranch(branch) {
    try {
      await this.repo("DELETE", `/git/refs/heads/${refPath(branch)}`);
    } catch (error) {
      if (!(error instanceof GitHubError && [404, 422].includes(error.status))) {
        throw error;
      }
    }
  }

  /**
   * The pull requests from a branch of the repository itself, never from a
   * fork's branch of the same name.
   *
   * @param {string} branch
   */
  async listPullsFrom(branch) {
    const head = encodeURIComponent(`${this.owner}:${branch}`);
    const pulls = await this.list(`/pulls?state=all&head=${head}`);
    return pulls.filter(
      (pull) => pull.head.ref === branch && pull.head.repo?.full_name === pull.base.repo.full_name,
    );
  }

  /** @param {{ title: string, body: string, head: string, base: string }} pull */
  createPull(pull) {
    return this.repo("POST", "/pulls", pull);
  }

  /**
   * @param {number} number
   * @param {string[]} labels
   */
  addLabels(number, labels) {
    return this.repo("POST", `/issues/${number}/labels`, { labels });
  }

  /**
   * @param {number} number
   * @param {string[]} assignees
   */
  addAssignees(number, assignees) {
    return this.repo("POST", `/issues/${number}/assignees`, { assignees });
  }

  /** @param {number} number */
  listComments(number) {
    return this.list(`/issues/${number}/comments`);
  }

  /**
   * @param {number} number
   * @param {string} body
   */
  createComment(number, body) {
    return this.repo("POST", `/issues/${number}/comments`, { body });
  }

  /**
   * @param {number} id
   * @param {string} body
   */
  updateComment(id, body) {
    return this.repo("PATCH", `/issues/comments/${id}`, { body });
  }

  /**
   * @param {number} commentId
   * @param {string} content
   */
  react(commentId, content) {
    return this.repo("POST", `/issues/comments/${commentId}/reactions`, { content });
  }

  /**
   * Whether the account may push to the repository. An app never can, for
   * GitHub answers `none` for it.
   *
   * @param {{ login: string, id: number }} user
   */
  async canWrite(user) {
    try {
      const answer = await this.repo(
        "GET",
        `/collaborators/${encodeURIComponent(user.login)}/permission`,
      );
      // A login can change hands: check that the answer is about this account.
      return answer.user?.id === user.id && ["admin", "write"].includes(answer.permission);
    } catch (error) {
      if (error instanceof GitHubError && [403, 404].includes(error.status)) {
        return false;
      }
      throw error;
    }
  }
}
