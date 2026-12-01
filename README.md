# gh-review-queue

A [GitHub CLI](https://cli.github.com/) extension that shows the open pull requests of a GitHub organization as a review queue in your browser: who still has to review, what was already reviewed, and which pull requests are ready to merge. It refreshes on its own and can notify you when someone requests your review.

It runs on your machine. All GitHub calls go through `gh`, with your own login; the extension never reads or stores a token.

## Requirements

- [GitHub CLI](https://cli.github.com/) 2.x, authenticated (`gh auth login`) with the default `repo` and `read:org` scopes.
- Node.js 18 or newer.
- On Windows, `gh` runs interpreted extensions through `sh`, which comes with Git for Windows. This path has not been tested yet.

## Install

```sh
gh extension install nunomazer/gh-review-queue
```

Upgrade with `gh extension upgrade review-queue`.

## Use

```sh
gh review-queue --org acme
```

| Option | Default | Meaning |
|---|---|---|
| `--org <org>` | required | Organization whose open pull requests are listed |
| `--port <n>` | `7357` | Local port for the page |
| `--no-open` | off | Do not open the browser |
| `--help` | | Print usage |

The page lives at `http://localhost:<port>` while the command runs. Stop it with Ctrl+C.

## What the page shows

Open, non-draft pull requests of non-archived repositories in the organization (`org:<org> is:pr is:open draft:false archived:false`).

For each pull request: reviewers still pending, who approved, who requested changes, CI of the last commit, age since it was opened, and a state.

| State | Meaning |
|---|---|
| Changes requested | A reviewer's latest review requests changes (or GitHub's review decision says so) |
| Ready to merge | Approval reached and nothing blocks the merge |
| Approved, blocked | Approval reached, but something blocks the merge (see below) |
| Awaiting review | Approval not reached and at least one reviewer is pending |
| No reviewer | Approval not reached and nobody is pending |

Approval follows GitHub when the base branch has a required-review rule. Without a rule, one approval from a person (not a bot, not the author) with no pending change request counts; those pull requests carry a `no repo rule` tag.

| Block reason | Meaning |
|---|---|
| CI failing | Checks failed or errored |
| CI running | Checks are pending or expected |
| Merge conflict | The branch conflicts with its base |
| Blocked by GitHub | Branch protection or rulesets block the merge |
| Mergeability pending | GitHub has not finished computing mergeability |

Filters: reviewer (including teams and `(no reviewer)`), author and repository. `My queue` selects your own login. Sort by oldest, newest or repository, optionally grouped by repository. The refresh interval (1 to 30 minutes, default 5) and filters are remembered by your browser.

## Notifications

Click `Enable notifications` once. While the page is open (in any tab, even in the background), you get a system notification when a pull request enters your review queue. Pull requests that are new to you are also highlighted and counted in the tab title until you open them or press `Mark as seen`. Review requests to a team are not counted as yours.

## Limits

- GitHub search returns at most 1,000 results; larger organizations show the first 1,000 open pull requests.
- Each refresh costs a few GraphQL points (about 6 for 90 open pull requests) and takes several seconds.

## Development

```sh
npm test
node src/cli.js --org acme --no-open
gh extension install .   # run the local checkout as `gh review-queue`
```

## License

[MIT](LICENSE)
