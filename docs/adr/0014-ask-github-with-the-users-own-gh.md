# ADR 0014: Ask GitHub with the user's own gh

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

The plugin reads from briefs and posts which issues, pull requests and commits a Member worked on. Their state and title are only on GitHub, and Members rarely name their pull request. Until now the plugin promised that it makes no request to a server.

## Decision

Desktop requests GitHub details while the Members list is visible; an authenticated dashboard client can also call `GET /swarms/<id>/work?github=1` with the tab closed and see private titles available to the service’s `gh` login. Work links are on by default. Only repository names, issue and pull request numbers, and commit IDs go to GitHub. Set `show_work_links: false` to disable them.

- **`gh` with its own login.** One `gh api graphql` for up to 200 items, read only. The plugin reads no token and no file of `gh`.
- **A small environment.** `gh` gets what it needs to start, to find its login and to reach the network. It gets no `GH_TOKEN`, no `GITHUB_TOKEN` and no provider key: Hermes serves several profiles from one process, so such a value can belong to another one.
- **Nothing more than agreed.** Its update check and its usage report are off. The report would leave through a second process.
- **It never waits for a person, and it always ends.** No terminal, no question, 10 seconds, 4 MiB. Then the whole process group is stopped.
- **The query holds only checked values,** as one argument and never through a shell.
- **The answer is text of strangers.** Texts are cut and lose control characters, a commit must be the one that was asked about, and the plugin builds each address.
- **A failure is one word.** What `gh` or GitHub writes about an error is not passed on.
- **Nothing is kept.** The answer goes to the dashboard client that asked, because it can hold titles of a private repository.

GitHub also corrects the line: it adds the pull requests that belong to the issue or the commit, and removes what it does not know and what was closed before the Member joined.

## Consequences

- All profiles of one user share the login of `gh`, unless Hermes gives a profile a home folder of its own, as in a container. A login that exists only as a variable of a profile does not count.
- A login that cannot see the repository of the Swarm leaves the links without a state.
- The other promise stays: no Python network module, and no other request.
  - **Update (ADR 0015):** there is now one more request. When a worker asks for advice, Hermes sends its history to the model provider. The plugin still imports no Python network module.

## Rejected options

- **The token of the profile.** It works without `gh`, but then the plugin handles a secret.
- **Hermes' own preview of pull requests.** It is not in the interface for plugins, and it knows neither issues nor commits.
- **Requests without a login.** 60 each hour, public repositories only, and one for each item.
- **Off by default.** The owner chose on, with this disclosure.
