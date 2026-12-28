/** @typedef {import("./backport.js").Result} Result */

/** @param {Result[]} results */
function headline(results) {
  const failed = results.filter((result) => result.status === "failed").length;
  if (failed === results.length) {
    return "No backports have been created";
  }
  if (failed > 0) {
    return `Backport failed for ${failed} of ${results.length} branches`;
  }
  if (results.every((result) => result.status === "not_needed")) {
    return "No backport pull request was needed";
  }
  return "Backports have been created";
}

/** @param {Result[]} results */
export function report(results) {
  const title = headline(results);
  const summary = results.map((result) => `* ${result.details}`).join("\n");
  return {
    conclusion: results.some((result) => result.status === "failed") ? "failure" : "success",
    title,
    summary,
    pullRequests: results.map(({ branch, status, number, url, conflicting }) => ({
      branch,
      status,
      number,
      url,
      conflicting,
    })),
  };
}
