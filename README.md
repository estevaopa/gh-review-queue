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

## Terminal output

To read the queue in the terminal instead of the browser, add one of these modes. No server is started and no browser is opened.

```sh
gh review-queue --org acme --print                 # print the queue once and exit
gh review-queue --org acme --print --mine --flat   # only PRs waiting on your review, one list
gh review-queue --org acme --watch --interval 2    # redraw every 2 minutes until Ctrl+C
gh review-queue --org acme --json --author sam     # JSON, for scripts and `gh --jq`
```

| Option | Default | Meaning |
|---|---|---|
| `--print` | | Print the queue once and exit |
| `--watch` | | Clear the screen and print the queue again every `--interval` minutes |
| `--interval <min>` | `5` | Minutes between refreshes in `--watch` (1 to 30) |
| `--json` | | Print the filtered pull requests as JSON and exit |
| `--mine` | | Only pull requests that ask for your review directly (not through a team) |
| `--reviewer <login\|team:slug>` | | Only pull requests waiting on that reviewer or team |
| `--no-reviewer` | | Only pull requests with nobody pending |
| `--author <login>` | | Only pull requests opened by that login |
| `--repo <name>` | | Only pull requests of that repository |
| `--sort oldest\|newest\|repo` | `oldest` | Order of the pull requests |
| `--flat` | off | One list instead of grouping by repository; each line carries the repository name |

Each pull request takes two lines: number, state, title, age and CI, then the author, block reasons, approvals, change requests and pending reviewers. The states and block reasons are the same as on the page. In a terminal the output is colored, the pull request number is a link (in terminals that support links), titles are cut to the window width and a progress line shows what is being loaded; when the output is piped, nothing is colored or cut. Set `NO_COLOR` to turn colors off.

In `--watch`, the first refresh sets a baseline. A pull request that asks for your review after that is tagged `new` and rings the terminal bell. If a refresh fails, the last queue stays on screen under the error; on a rate limit, the next refresh waits until the limit resets.

## What the page shows

Open, non-draft pull requests of every non-archived repository in the organization. The extension lists the repositories that have open pull requests and loads them one by one, four at a time, in name order. A strip under the header says what is being loaded (`Loading repositories…`, `Loading repo-a (3 of 18)…`, `Checking mergeability of repo-a…`), and each repository appears as soon as it is loaded.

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

Filters: reviewer (including teams and `(no reviewer)`), author and repository. `My queue` selects your own login. Sort by oldest, newest or repository. `View` shows the pull requests grouped by repository or as one list; in the list each card carries its repository name. The refresh interval (1 to 30 minutes, default 5), the view and the filters are remembered by your browser.

## Refreshing

- The process keeps the last refresh in memory. Opening or reloading the page shows it at once and starts a new refresh in the background.
- Automatic refreshes (the timer of each open tab, and opening the page) reuse the last refresh when it finished less than 60 seconds ago, so several tabs do not multiply the cost. `Refresh` always asks GitHub.
- If one repository fails to load, the others still refresh; that repository keeps its previous data and is named in a notice.
- If the GitHub GraphQL rate limit is reached, the page says so and when the next refresh will happen. The process stops calling GitHub until the limit resets (5 minutes for GitHub's secondary limit).

## Notifications

Click `Enable notifications` once. While the page is open (in any tab, even in the background), you get a system notification when a pull request enters your review queue. Pull requests that are new to you are also highlighted and counted in the tab title until you open them or press `Mark as seen`. Review requests to a team are not counted as yours.

## Limits

- Cost and time grow with the number of repositories that have open pull requests: about 1 GraphQL point and a few seconds per repository, four in parallel. An organization with 18 such repositories and 90 open pull requests costs about 25 points and 15–25 seconds per refresh.
- GitHub allows 5,000 GraphQL points per hour per user, shared with everything else you do through the GraphQL API. With a 5-minute interval the example above uses about 300 points per hour; with a 1-minute interval and many repositories, a large share of the quota.

## Development

```sh
npm test
node src/cli.js --org acme --no-open
gh extension install .   # run the local checkout as `gh review-queue`
```

## License

[MIT](LICENSE)
