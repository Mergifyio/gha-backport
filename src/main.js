import { readFileSync } from "node:fs";
import { Action } from "./action.js";
import { GitHub } from "./github.js";
import { readInputs } from "./inputs.js";
import { Runner } from "./runner.js";

const { env } = process;
const runner = new Runner(env);
try {
  const inputs = readInputs(env);
  const github = new GitHub({
    token: inputs.token,
    repository: env.GITHUB_REPOSITORY ?? "",
    apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
    graphqlUrl: env.GITHUB_GRAPHQL_URL ?? "https://api.github.com/graphql",
  });
  const action = new Action({
    github,
    inputs,
    runner,
    eventName: env.GITHUB_EVENT_NAME ?? "",
    event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8")),
    serverUrl: env.GITHUB_SERVER_URL ?? "https://github.com",
  });
  await action.run();
} catch (error) {
  const { message } = /** @type {Error} */ (error);
  runner.setOutput("conclusion", "failure");
  runner.setOutput("pull_requests", "[]");
  runner.setOutput("summary", message);
  runner.addSummary(`#### No backports have been created\n\n${message}`);
  runner.fail(message);
}
