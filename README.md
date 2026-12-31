# Mergify Backport

GitHub Action that copies a merged pull request to other branches: it
cherry-picks the commits onto each branch, and opens a pull request with them.
A rule of yours starts it, such as a label, or a `/backport` comment.

It does the job of the [`backport`
action](https://docs.mergify.com/workflow/actions/backport) and
[command](https://docs.mergify.com/commands/backport) of Mergify's Workflow
Automation, and needs no Mergify account or app. See [Coming from
Mergify](#coming-from-mergify).

## Usage

```yaml
# .github/workflows/backport.yml
name: Backport

on:
  pull_request_target:
    types: [closed, labeled]
  issue_comment:
    types: [created]

permissions: {}

jobs:
  backport:
    if: >-
      github.event.pull_request.merged
      || (github.event.issue.pull_request && contains(github.event.comment.body, '/backport'))
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
    steps:
      # A merged pull request with the `backport v1` label goes to the `v1` branch.
      - if: contains(github.event.pull_request.labels.*.name, 'backport v1')
        uses: Mergifyio/gha-backport@v1
        with:
          branches: v1

      # A comment says where to: `/backport v1 v2`.
      - if: "!cancelled()"
        uses: Mergifyio/gha-backport@v1
```

Then give it the right to open pull requests, one of two ways:

- **With the default token**: turn on "Allow GitHub Actions to create and approve
  pull requests" in the repository's settings, under Actions > General. On
  github.com, your CI then waits on each backport until someone with write access
  selects "Approve workflows to run". On GitHub Enterprise Server, this token
  starts no CI at all.
- **With a GitHub App token** or a personal access token: your CI runs on the
  backports without approval. The App needs the **Contents** and **Pull requests**
  write permissions, and **Workflows** to backport changes to workflow files.

  ```yaml
      - uses: actions/create-github-app-token@v3
        id: app-token
        with:
          client-id: ${{ vars.BACKPORT_APP_CLIENT_ID }}
          private-key: ${{ secrets.BACKPORT_APP_PRIVATE_KEY }}
      - uses: Mergifyio/gha-backport@v1
        with:
          token: ${{ steps.app-token.outputs.token }}
  ```

### With a rule

A step with `branches` or `regexes` backports the pull request of the event, once
it is merged. `regexes` leaves out the branch it was merged into, and the backports'
own branches. The step's `if:` holds your conditions. With the `labeled` type, a
label added after the merge starts the backport too.

A pull request goes once to each branch: a later event finds its backport, even a
closed one, and opens no other.

### With a comment

A step with neither `branches` nor `regexes` runs the comments. One that starts a
line with `/backport`, followed by one or more branches, backports the pull
request there. The action answers in a comment.

- On a pull request that is not merged yet, the backport waits for the merge. The
  `closed` type of `pull_request_target` starts it.
- Only a person who can push to the repository is obeyed. The action asks GitHub
  when the comment is posted, and again at the merge if the comment waited for
  it. It reacts with 😕 to anyone else.
- A step that names `branches` or `regexes` does nothing on a comment, unless it also
  sets `pull_request`: your `if:` then decides who may start it.
- An app is not obeyed, nor is a workflow that comments with `GITHUB_TOKEN`: run
  the action from that workflow instead, with `pull_request` and `branches`.

### By hand

```yaml
on:
  workflow_dispatch:
    inputs:
      pull_request:
        required: true
      branches:
        required: true

permissions: {}

jobs:
  backport:
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: Mergifyio/gha-backport@v1
        with:
          pull_request: ${{ inputs.pull_request }}
          branches: ${{ inputs.branches }}
```

Asked by hand or in a comment, a backport that was closed without being merged is
opened again.

## Inputs

| Input                  | Default                                                               | Description                                                                                                                                                                                                          |
| ---------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`                | `${{ github.token }}`                                                 | Token that pushes the branches and opens the pull requests.                                                                                                                                                          |
| `pull_request`         | the event's                                                           | Number of the pull request to backport.                                                                                                                                                                              |
| `branches`             |                                                                       | Branches to backport to, separated by spaces or new lines (30 at most).                                                                                                                                              |
| `regexes`              |                                                                       | JavaScript regular expressions, one per line (30 at most): the pull request also goes to the branches whose name they match from its first character. The action fails in a repository with more than 1000 branches. |
| `ignore_conflicts`     | `true`                                                                | Whether to open the pull request with the conflict markers in it when a commit does not apply. When `false`, the backport fails instead.                                                                             |
| `merge_conflict_style` | `merge`                                                               | Style of the conflict markers, `merge` or `diff3`.                                                                                                                                                                   |
| `labels`               |                                                                       | Labels to add to the backports, one per line (30 at most).                                                                                                                                                           |
| `label_conflicts`      | `conflicts`                                                           | Label to add to a backport opened with conflicts.                                                                                                                                                                    |
| `assignees`            |                                                                       | Users to assign to the backports, one per line (10 at most). `{{ author }}` is the author of the original pull request, and `{{ merged_by }}` the user who merged it.                                                |
| `title`                | `{{ title }} (backport #{{ number }})`                                | Title of the backports.                                                                                                                                                                                              |
| `body`                 | the original body, and a line that links to the original pull request | Body of the backports.                                                                                                                                                                                               |
| `report_mode`          | `check`                                                               | `check` reports in the job and its summary. Add `comment` to also comment on the original pull request. A `/backport` comment always gets an answer.                                                                 |
| `command`              | `/backport`                                                           | What a comment line starts with to ask for a backport. One per line, for several.                                                                                                                                    |

`title` and `body` take these variables:

| Variable                      | Value                                                |
| ----------------------------- | ---------------------------------------------------- |
| `{{ title }}`                 | Title of the original pull request                   |
| `{{ number }}`                | Its number                                           |
| `{{ author }}`                | Login of its author                                  |
| `{{ base }}`                  | Its base branch                                      |
| `{{ destination_branch }}`    | Branch it is backported to                           |
| `{{ body }}`                  | Its body (`body` only)                               |
| `{{ cherry_pick_error }}`     | What git says of the conflicts, if any (`body` only) |
| `{{ cherry_picked_commits }}` | SHAs of the commits, one per line (`body` only)      |

## Outputs

| Output          | Value                                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `conclusion`    | `success`, `failure`, or `skipped` when there was nothing to do                                                                               |
| `pull_requests` | JSON array with an object per branch: `branch`, `status` (`created`, `existing`, `not_needed` or `failed`), `number`, `url` and `conflicting` |
| `summary`       | Result of the backports, in Markdown                                                                                                          |

The job fails when a backport fails. The other branches still get theirs. Run the
job again once the cause is fixed.

## What it cherry-picks

- After a merge commit, the commits of the pull request, without the merges of the
  base branch into it. A change made in such a merge, such as the resolution of a
  conflict, is left out too: check the backport, or squash those pull requests.
- After a squash or a rebase, the commits the merge wrote on the base branch.

It skips a commit whose changes the branch already has, and opens no pull request
when that leaves nothing. It cannot backport:

- a pull request that contains the merge of another branch;
- one that a rebase merged with more than 50 commits, or a merge commit with more
  than 250.

Each backport has the head branch `mergify/bp/<branch>/pr-<number>`.

## Security

The action runs with write access, on titles, bodies, branch names and comments
that anyone can write.

- It never checks out nor runs the code of a pull request, which is why
  [`pull_request_target`](https://docs.github.com/en/actions/reference/security/secure-use)
  is safe here. Keep it so: add no step that checks it out to this job.
- git runs with no hook, and applies no filter or merge driver that a
  `.gitattributes` names.
- Titles, bodies and names reach git and GitHub as arguments and JSON, never
  through a shell. A variable's value is never expanded again.
- It has no dependency: the code that runs is the code in [`src`](src).

## Coming from Mergify

| In `.mergify.yml`           | Here                                                                       |
| --------------------------- | -------------------------------------------------------------------------- |
| The rule's `conditions`     | The step's `if:`                                                           |
| The action's options        | The inputs of the same name, with one value per line for a list            |
| `defaults.actions.backport` | Inputs repeated in each step                                               |
| `@mergifyio backport v1`    | `/backport v1`, or set `command: "@mergifyio backport"` to keep your habit |

While the Mergify app is installed, it answers `@mergifyio` comments too: change
`command` only once it no longer does.

These differ:

- **`bot_account`**: `token` replaces it, and the backports belong to the account of
  the token. The action cannot open a pull request as its author
  (`bot_account: "{{ author }}"`): use `assignees: "{{ author }}"` to give it to
  them. The commits keep their author.
- **`commands_restrictions`**: a comment needs the right to push. Restrict it further
  in the step's `if:`.
- **Commands posted by an app or by `GITHUB_TOKEN`** are not obeyed: see [With a
comment](#with-a-comment).
- **`regexes`** are JavaScript regular expressions: a named group is `(?<name>…)`.
- **Two rules for the same branch**: the second one finds the backport of the first, and
  does not add its own labels and assignees to it.
- **`@mergifyio refresh`**: run the job again.

## Development

```shell
npm ci
npm run check
npm test

# Opens and closes real pull requests in the repository you name.
GITHUB_REPOSITORY=owner/repo GITHUB_TOKEN=$(gh auth token) npm run test:functional
```

The last scenario needs this repository's workflows on the default branch of the one
you name.
