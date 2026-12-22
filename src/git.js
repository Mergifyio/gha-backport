import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { BackportError } from "./errors.js";
import { codeBlock } from "./markdown.js";

const TIMEOUT_MS = 10 * 60 * 1000;

/**
 * What a `.gitattributes` could make git run, or change in the files. A clone's
 * `info/attributes` has the last word on them.
 */
const NO_ATTRIBUTES =
  "* !conflict-marker-size !crlf !eol !filter !ident !merge !text !working-tree-encoding\n";

const RESOLVE_BY_HAND =
  "Cherry-pick the pull request's commits onto the branch yourself and resolve the conflict.";

export class GitError extends Error {
  /** @param {string} output */
  constructor(output) {
    super(`git failed:\n${codeBlock(output)}`);
    this.output = output;
  }
}

/** A branch of the same name appeared since the action looked for it. */
export class BranchTakenError extends Error {}

/**
 * A repository made for one backport, and deleted after it. Nothing of the
 * pull request runs in it: no hook, no filter or merge driver its
 * `.gitattributes` names, and no file is checked out until a commit touches it.
 */
class Clone {
  /**
   * @param {string} directory
   * @param {{ url: string, token: string }} remote
   * @param {{ user: { login: string, id: number }, conflictStyle: string, noreplyHost: string }} options
   */
  constructor(directory, remote, { user, conflictStyle, noreplyHost }) {
    this.directory = directory;
    const credentials = Buffer.from(`x-access-token:${remote.token}`).toString("base64");
    // In the environment, for a command line or a file would show the token.
    const config = {
      "commit.gpgSign": "false",
      "core.attributesFile": devNull,
      "core.autocrlf": "false",
      "core.fsmonitor": "false",
      "core.hooksPath": devNull,
      "core.symlinks": "false",
      "credential.helper": "",
      "gc.auto": "0",
      [`http.${new URL(remote.url).origin}/.extraHeader`]: `Authorization: Basic ${credentials}`,
      "merge.conflictStyle": conflictStyle,
      "rerere.enabled": "false",
      "user.email": `${user.id}+${user.login}@users.noreply.${noreplyHost}`,
      "user.name": user.login,
    };
    this.env = {
      ...process.env,
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: String(Object.keys(config).length),
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      ...Object.fromEntries(
        Object.entries(config).flatMap(([key, value], index) => [
          [`GIT_CONFIG_KEY_${index}`, key],
          [`GIT_CONFIG_VALUE_${index}`, value],
        ]),
      ),
    };
  }

  /**
   * @param {string[]} args
   * @returns {Promise<string>}
   */
  run(...args) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        args,
        {
          cwd: this.directory,
          env: this.env,
          maxBuffer: 64 * 1024 * 1024,
          timeout: TIMEOUT_MS,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve(stdout);
          } else if (error.killed) {
            reject(new BackportError("git did not finish within 10 minutes. Run the job again."));
          } else {
            reject(new GitError([stdout, stderr].join("").trim() || error.message));
          }
        },
      );
      child.stdin?.end();
    });
  }

  /** Whether git exits with 0. */
  async succeeds(/** @type {string[]} */ ...args) {
    try {
      await this.run(...args);
      return true;
    } catch (error) {
      if (error instanceof GitError) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Cherry-pick a commit, and return git's account of the conflict if it does
   * not apply, or null.
   *
   * @param {string} sha
   * @returns {Promise<string | null>}
   */
  async cherryPick(sha) {
    try {
      await this.run("cherry-pick", "--allow-empty-message", "-x", sha);
      return null;
    } catch (error) {
      if (
        !(error instanceof GitError) ||
        !(await this.succeeds("rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"))
      ) {
        throw error;
      }
      const unmerged = await this.run("ls-files", "--unmerged");
      if (!unmerged && (await this.succeeds("diff", "--cached", "--quiet"))) {
        // The branch already has the change.
        await this.run("cherry-pick", "--skip");
        return null;
      }
      if (/^160000 /m.test(unmerged) || /\t\.gitmodules$/m.test(unmerged)) {
        throw new BackportError(
          `Commit ${sha} conflicts on a submodule:\n${codeBlock(error.output)}\n${RESOLVE_BY_HAND}`,
          { conflicting: true },
        );
      }
      return await this.run("status");
    }
  }
}

/**
 * Push a branch with the commits cherry-picked onto the target branch.
 *
 * @param {object} options
 * @param {{ url: string, token: string }} options.remote
 * @param {{ login: string, id: number }} options.user
 * @param {string} options.noreplyHost
 * @param {string} options.target
 * @param {string} options.destination
 * @param {string[]} options.commits
 * @param {boolean} options.ignoreConflicts
 * @param {string} options.conflictStyle
 * @returns {Promise<{ pushed: boolean, conflicts: string }>}
 */
export async function pushBackport({
  remote,
  user,
  noreplyHost,
  target,
  destination,
  commits,
  ignoreConflicts,
  conflictStyle,
}) {
  const directory = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), "backport-"));
  try {
    const git = new Clone(directory, remote, { user, conflictStyle, noreplyHost });
    await git.run("init", "--quiet", "--initial-branch=empty");
    await mkdir(join(directory, ".git", "info"), { recursive: true });
    await writeFile(join(directory, ".git", "info", "attributes"), NO_ATTRIBUTES);
    await git.run("remote", "add", "origin", remote.url);
    await git.run("config", "remote.origin.promisor", "true");
    await git.run("config", "remote.origin.partialclonefilter", "blob:none");
    await git.run("sparse-checkout", "set", "--no-cone", "--stdin");
    // A pick needs a commit and its parent, never more.
    await git.run(
      "fetch",
      "--quiet",
      "--no-tags",
      "--depth=2",
      "origin",
      `refs/heads/${target}:refs/remotes/origin/${target}`,
      ...commits,
    );
    await git.run("checkout", "--quiet", "-b", destination, `refs/remotes/origin/${target}`);

    let conflicts = "";
    for (const sha of commits) {
      const conflict = await git.cherryPick(sha);
      if (conflict === null) {
        continue;
      }
      conflicts += `Cherry-pick of ${sha} has failed:\n${codeBlock(conflict)}\n\n`;
      if (!ignoreConflicts) {
        throw new BackportError(`${conflicts}${RESOLVE_BY_HAND}`, { conflicting: true });
      }
      await git.run("add", "--sparse", "--all");
      await git.run("commit", "--quiet", "--no-edit", "--allow-empty", "--allow-empty-message");
    }

    const [head, base] = (
      await git.run("rev-parse", "HEAD", `refs/remotes/origin/${target}`)
    ).split("\n");
    if (head === base) {
      return { pushed: false, conflicts };
    }
    try {
      await git.run(
        "push",
        "--quiet",
        "origin",
        `refs/heads/${destination}:refs/heads/${destination}`,
      );
    } catch (error) {
      if (error instanceof GitError) {
        if (/\[rejected\]|cannot lock ref|reference already exists/.test(error.output)) {
          throw new BranchTakenError(error.message);
        }
        if (/without `?workflows?`? (permission|scope)/.test(error.output)) {
          throw new BackportError(
            `${error.message}\nThe backport changes a workflow file, which the token may not push, and the default \`GITHUB_TOKEN\` never may. Set \`token\` to a GitHub App installation token with the \`workflows\` permission, or to a personal access token with the \`workflow\` scope.`,
          );
        }
      }
      throw error;
    }
    return { pushed: true, conflicts };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
