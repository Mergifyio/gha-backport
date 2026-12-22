import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

/** What the action tells the runner it runs in. */
export class Runner {
  /** @param {NodeJS.ProcessEnv} env */
  constructor(env) {
    this.env = env;
    /**
     * Branch names and git's output are logged, and a line starting with `::`
     * would be a command to the runner.
     */
    this.resume = randomUUID();
    process.stdout.write(`::stop-commands::${this.resume}\n`);
  }

  /** @param {string} message */
  log(message) {
    process.stdout.write(`${message}\n`);
  }

  /**
   * @param {string} name
   * @param {string} value
   */
  setOutput(name, value) {
    if (this.env.GITHUB_OUTPUT) {
      const delimiter = randomUUID();
      appendFileSync(this.env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
    }
  }

  /** @param {string} markdown */
  addSummary(markdown) {
    if (this.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(this.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
    }
  }

  /** @param {string} message */
  warn(message) {
    this.#annotate("warning", message);
  }

  /** @param {string} message */
  fail(message) {
    this.#annotate("error", message);
    process.exitCode = 1;
  }

  /**
   * @param {"warning" | "error"} level
   * @param {string} message
   */
  #annotate(level, message) {
    const line = message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    process.stdout.write(`::${this.resume}::\n::${level}::${line}\n`);
    process.stdout.write(`::stop-commands::${this.resume}\n`);
  }
}
