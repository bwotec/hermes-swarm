# Routes for Members

A job says what a Member does. A route tells Hermes which model to use for it. The Lead reads route names and descriptions when it assigns work. You choose the provider and model for each route. Several routes can use the same model.

You can start with no routes. With `model_map`, a job without a matching route runs on the default route, or on the Lead's model if you marked no default. Without `model_map`, Hermes uses its normal subagent settings. See [A job without a route](operations.md#a-job-without-a-route).

## Set up first

For a coding project, start with the first three. Add the fourth if you want workers to be able to ask for help.

1. **`code`** writes the change and its tests. Make it the default if most of your work is implementation.
2. **`review`** gives another Member the brief and the finished change to compare. Try a different model so the checker is less likely to share the writer's blind spots.
3. **`research`** checks outside sources while the team works. Ask for links so the writer can verify a claim before relying on it.
4. **`advisor`** lets a stuck worker ask for one next step instead of repeating a failed attempt. Read [what a request sends and costs](#names-with-special-effects) before adding it.

## Setup

Use the official Hermes plugin `advanced-delegation` in the profile where you chat. If it’s already enabled, skip the install command. If it’s installed but disabled, run `hermes plugins enable advanced-delegation` instead. These routes apply to the whole profile, not just Swarm.

```bash
hermes plugins install advanced-delegation --enable
hermes config path
```

In the `config.yaml` shown by the second command, merge the following settings into `delegation`. Keep any other settings and routes you need. Replace each `<provider>` and `<model>` with a provider and model you already use. Here `code` is the fallback when no route is chosen.

```yaml
delegation:
  backend: model_map
  backends:
    model_map:
      default: code
      options:
        - name: code
          description: Write or change code and tests.
          provider: <provider>
          model: <model>
        - name: review
          description: Read finished work and report gaps with evidence.
          provider: <provider>
          model: <model>
        - name: research
          description: Read outside sources and return findings with links.
          provider: <provider>
          model: <model>
```

Leave Swarm's `member_models` on `auto` or set it to `routes`. With `model_map`, both let the Lead choose among the configured routes. [Check the setup](#check-your-routes) before adding more.

## Names with special effects

- **`advisor`** is the only name that turns on a feature, on Hermes 1.1.0 or later. A stuck worker can ask for one next step. A request can cost money and sends the worker's question and recent history, including its brief, messages, tool calls and results. These may contain private text. The worker, route and main model (both saved and in use) must use the same provider and address. Remove or rename the route to turn advice off. See [Advice for a worker](operations.md#advice-for-a-worker).
- **`orchestrate`** is the job of a [Lane's sub-coordinator](operations.md#a-lane-with-a-sub-coordinator). It runs on that route when available. Adding the route does not create a Lane.
- **`review`, `security`, `judge`, `adversary` and `qa`** suggest the verifier role for a task that has no Member on the roster yet. They do not override a role you assigned.
- **`general`, `orchestrate`, `observer` and `advisor`** are valid jobs but do not appear among the 27 jobs offered to the Lead. A configured route with one of these names can still appear in the routes list. **`observer`** has no automatic part in a Swarm. Adding it does not start a watcher.

## All 31 routes

These descriptions are starting points. Copy a row's description or use the [complete options block](#copy-all-routes). You only need the routes you want.

### Build

| Route | Description |
| --- | --- |
| `code` | Write source code and tests for a clear feature, refactor or known fix. Use frontend for interfaces and debug for an unknown cause. |
| `frontend` | Build or change screens, layouts, styles and components. Testing finished screens is qa. |
| `media` | Create or edit images, animation and video, including art direction. App screens go to frontend. |

### Check

| Route | Description |
| --- | --- |
| `review` | Read one finished result against its requirements. Report only gaps you can show with evidence. Testing screens is qa, challenging the approach is adversary and comparing candidates is judge. |
| `qa` | Test a running app through its screens. Report pass or fail for each expected result with screen text or a screenshot. No fixes. Finding the cause is debug. |
| `security` | Assess security risks in code, systems, devices or accounts. Check exposure, permissions and safeguards. Use this even when the task looks like audit or review. Apply known fixes with code or ops. |
| `adversary` | Challenge a decision and its assumptions, not just compliance with requirements. Rank objections by strength, concede what holds up and defend the best alternative with evidence. Read only. Checking compliance is review. |
| `judge` | Compare independent finished solutions to the same task. Pick one, explain why and note what to keep from the others. Read only. One result goes to review, an unbuilt choice to design. |

### Decide

| Route | Description |
| --- | --- |
| `advisor` | Read a stuck agent's goal, attempts and question. Recommend one way forward, why and the first step. Leave the work to the agent. Diagnosis is debug, architecture is design and challenging a decision is adversary. |
| `design` | Decide how to build something. Compare architectures, interfaces and trade-offs before implementation. Screen layout goes to frontend and finished candidates to judge. |
| `plan` | Turn a settled goal or design into ordered steps with dependencies, risks and checks. No implementation. Open design decisions go to design. |
| `simplify` | Strip jargon and unnecessary layers from a complex idea or design. Explain what matters and what can go in a few plain sentences. Choosing a new architecture is design. |

### Find out

| Route | Description |
| --- | --- |
| `research` | Read outside sources and return findings with source links. Use audit for our own systems. |
| `audit` | Inspect our systems, code or settings without changing them. Explain how things work or assess risk when nothing is known to be broken. Security risks go to security, failures to debug. |
| `inventory` | List facts from our systems, such as versions, files, services or settings. Read only. Explaining or assessing them is audit. |
| `debug` | Reproduce an unexpected failure and use logs and traces to find its cause. A known fix goes to code or ops. |
| `reverse` | Use a binary or decompiled code as the source of truth. Explain a program, port it or check that rebuilt functions match. Security analysis goes to security. |
| `data` | Analyze structured data, reconcile totals and check calculations. Changing only the format is convert. |

### Write and convert

| Route | Description |
| --- | --- |
| `writing` | Write new prose for people, such as guides, messages and release notes. Use plan for steps, design for technical decisions, summarize for summaries and translate for translations. |
| `translate` | Translate existing text without adding or removing content. Keep the meaning, tone and formatting. Shortening is summarize. |
| `summarize` | Condense a document, log or conversation already at hand. No judgment or new sources. Finding sources is research. |
| `extract` | Pull specified fields, facts or rules from supplied material into a fixed format. No interpretation. Finding sources is research. |
| `classify` | Sort supplied items into fixed categories and return the requested format. No judgment beyond the category. Parallel slices of one batch go to swarm. |
| `convert` | Change the format of supplied content without changing its meaning. Analysis goes to data and translation to translate. |

### Run

| Route | Description |
| --- | --- |
| `ops` | Install, configure, restart, deploy or back up services and infrastructure from a shell when the change is clear. Unknown failures go to debug. |
| `browser` | Complete a task through a website or desktop app, such as filling a form. Reading for information is research. Testing expected behavior is qa. |
| `chore` | Perform one obvious step, such as copying files or running a given command and reporting its output. Checking screens is qa. |

### Coordinate

| Route | Description |
| --- | --- |
| `swarm` | Process one slice of a large mechanical or read-only batch in parallel with others, each with separate output. For a single worker or specialist work such as code, debug, audit, review or security, use the task's own route. |
| `orchestrate` | Take over coordination of a whole assignment. Divide it, delegate each part to a suitable agent, follow through and return one combined result. Do none of the parts yourself. |
| `observer` | Watch a live transcript against the goal and limits. Report drift, repetition or mistakes promptly with evidence and a correction, or report a clean finish. Do no work and do not contact the agent. Finished work goes to review. |

### Fallback

| Route | Description |
| --- | --- |
| `general` | Handle work that fits no other route or spans several routes. Prefer a specialist when one fits. |

## Copy all routes

Merge these entries into `delegation.backends.model_map.options` in the [setup](#setup) above. Keep one entry per name and replace every `<provider>` and `<model>`. **Omit `advisor` unless you want to enable paid requests for advice.**

<details>
<summary>Show all 31 routes as YAML</summary>

```yaml
options:
  - name: code
    description: "Write source code and tests for a clear feature, refactor or known fix. Use frontend for interfaces and debug for an unknown cause."
    provider: <provider>
    model: <model>
  - name: frontend
    description: "Build or change screens, layouts, styles and components. Testing finished screens is qa."
    provider: <provider>
    model: <model>
  - name: media
    description: "Create or edit images, animation and video, including art direction. App screens go to frontend."
    provider: <provider>
    model: <model>
  - name: review
    description: "Read one finished result against its requirements. Report only gaps you can show with evidence. Testing screens is qa, challenging the approach is adversary and comparing candidates is judge."
    provider: <provider>
    model: <model>
  - name: qa
    description: "Test a running app through its screens. Report pass or fail for each expected result with screen text or a screenshot. No fixes. Finding the cause is debug."
    provider: <provider>
    model: <model>
  - name: security
    description: "Assess security risks in code, systems, devices or accounts. Check exposure, permissions and safeguards. Use this even when the task looks like audit or review. Apply known fixes with code or ops."
    provider: <provider>
    model: <model>
  - name: adversary
    description: "Challenge a decision and its assumptions, not just compliance with requirements. Rank objections by strength, concede what holds up and defend the best alternative with evidence. Read only. Checking compliance is review."
    provider: <provider>
    model: <model>
  - name: judge
    description: "Compare independent finished solutions to the same task. Pick one, explain why and note what to keep from the others. Read only. One result goes to review, an unbuilt choice to design."
    provider: <provider>
    model: <model>
  - name: advisor
    description: "Read a stuck agent's goal, attempts and question. Recommend one way forward, why and the first step. Leave the work to the agent. Diagnosis is debug, architecture is design and challenging a decision is adversary."
    provider: <provider>
    model: <model>
  - name: design
    description: "Decide how to build something. Compare architectures, interfaces and trade-offs before implementation. Screen layout goes to frontend and finished candidates to judge."
    provider: <provider>
    model: <model>
  - name: plan
    description: "Turn a settled goal or design into ordered steps with dependencies, risks and checks. No implementation. Open design decisions go to design."
    provider: <provider>
    model: <model>
  - name: simplify
    description: "Strip jargon and unnecessary layers from a complex idea or design. Explain what matters and what can go in a few plain sentences. Choosing a new architecture is design."
    provider: <provider>
    model: <model>
  - name: research
    description: "Read outside sources and return findings with source links. Use audit for our own systems."
    provider: <provider>
    model: <model>
  - name: audit
    description: "Inspect our systems, code or settings without changing them. Explain how things work or assess risk when nothing is known to be broken. Security risks go to security, failures to debug."
    provider: <provider>
    model: <model>
  - name: inventory
    description: "List facts from our systems, such as versions, files, services or settings. Read only. Explaining or assessing them is audit."
    provider: <provider>
    model: <model>
  - name: debug
    description: "Reproduce an unexpected failure and use logs and traces to find its cause. A known fix goes to code or ops."
    provider: <provider>
    model: <model>
  - name: reverse
    description: "Use a binary or decompiled code as the source of truth. Explain a program, port it or check that rebuilt functions match. Security analysis goes to security."
    provider: <provider>
    model: <model>
  - name: data
    description: "Analyze structured data, reconcile totals and check calculations. Changing only the format is convert."
    provider: <provider>
    model: <model>
  - name: writing
    description: "Write new prose for people, such as guides, messages and release notes. Use plan for steps, design for technical decisions, summarize for summaries and translate for translations."
    provider: <provider>
    model: <model>
  - name: translate
    description: "Translate existing text without adding or removing content. Keep the meaning, tone and formatting. Shortening is summarize."
    provider: <provider>
    model: <model>
  - name: summarize
    description: "Condense a document, log or conversation already at hand. No judgment or new sources. Finding sources is research."
    provider: <provider>
    model: <model>
  - name: extract
    description: "Pull specified fields, facts or rules from supplied material into a fixed format. No interpretation. Finding sources is research."
    provider: <provider>
    model: <model>
  - name: classify
    description: "Sort supplied items into fixed categories and return the requested format. No judgment beyond the category. Parallel slices of one batch go to swarm."
    provider: <provider>
    model: <model>
  - name: convert
    description: "Change the format of supplied content without changing its meaning. Analysis goes to data and translation to translate."
    provider: <provider>
    model: <model>
  - name: ops
    description: "Install, configure, restart, deploy or back up services and infrastructure from a shell when the change is clear. Unknown failures go to debug."
    provider: <provider>
    model: <model>
  - name: browser
    description: "Complete a task through a website or desktop app, such as filling a form. Reading for information is research. Testing expected behavior is qa."
    provider: <provider>
    model: <model>
  - name: chore
    description: "Perform one obvious step, such as copying files or running a given command and reporting its output. Checking screens is qa."
    provider: <provider>
    model: <model>
  - name: swarm
    description: "Process one slice of a large mechanical or read-only batch in parallel with others, each with separate output. For a single worker or specialist work such as code, debug, audit, review or security, use the task's own route."
    provider: <provider>
    model: <model>
  - name: orchestrate
    description: "Take over coordination of a whole assignment. Divide it, delegate each part to a suitable agent, follow through and return one combined result. Do none of the parts yourself."
    provider: <provider>
    model: <model>
  - name: observer
    description: "Watch a live transcript against the goal and limits. Report drift, repetition or mistakes promptly with evidence and a correction, or report a clean finish. Do no work and do not contact the agent. Finished work goes to review."
    provider: <provider>
    model: <model>
  - name: general
    description: "Handle work that fits no other route or spans several routes. Prefer a specialist when one fits."
    provider: <provider>
    model: <model>
```

</details>

## Write a description

Say what the Member should deliver, where the next route takes over and whether the Member only reads. For example, “List installed services without changing them. Explaining what they do is audit.” This tells the Lead when to pick `inventory` instead of `audit`. A description is not a permission check.

## Check your routes

Run `hermes delegation config --show`. For the starter setup, look for `code`, `review` and `research`. Start a new chat after changing routes. Ask the Lead to list the routes with `swarm_admin(action="routes")`. Check the descriptions and the default in [the result](operations.md#title-and-routes).

Try a small task and check the route in **Members**. The Lead can pick another route. If you need a particular one, name it in the request.

## Standing instructions

`instructions` needs Hermes 1.0.8 or later. Earlier versions log a warning and ignore the text. Hermes includes it in the model’s instructions for every subagent on that route, even outside a Swarm. Swarm does not post it to the Board. Keep secrets out. These are directions, not access controls.

For this example, replace the `research` entry in the starter setup with `talos`. Here is the complete example:

```yaml
delegation:
  backend: model_map
  backends:
    model_map:
      default: code
      options:
        - name: code
          description: Write or change code and tests.
          provider: <provider>
          model: <model>
        - name: review
          description: Read finished work and report gaps with evidence.
          provider: <provider>
          model: <model>
        - name: talos
          description: Plan changes to Talos nodes.
          provider: <provider>
          model: <model>
          instructions: |
            Validate before applying a change. Never patch a node without approval.
            End your plan with a section called Health checks.
```

Run `hermes delegation config --show`. Look for all three routes and `brief` beside `talos`. Leave `member_models` on `auto` or choose `routes`. Without `model_map`, Swarm can still assign jobs but cannot choose these routes.

Start a new chat after changing routes. Try `/swarm-board:coordinator Start a Swarm with one worker to plan a Talos node change. Plan only: no shell commands or system changes.` In **Members**, check that the worker’s route is `talos`. On the **Board**, look for **Health checks** in the worker’s own post, because the Lead’s summary can leave it out. The Lead picks the route and can pick another one. If it does, name the route in your message.
