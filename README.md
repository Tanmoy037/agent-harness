<div align="center">

# Agent Harness

**A software company of AI agents.**

A director who researches, decides and checks the work. Designers who study real products before drawing anything.<br>
Engineers who map a codebase before touching it. QA, security and platform who sign off on the whole product.

![Node](https://img.shields.io/badge/node-%E2%89%A5%2020-3c873a)
![Roles](https://img.shields.io/badge/roles-13-4f46e5)
![Skills](https://img.shields.io/badge/skills-191-0ea5e9)
![Engines](https://img.shields.io/badge/engines-Codex%20%2B%20Claude-111827)
![Tests](https://img.shields.io/badge/tests-41%20passing-16a34a)

</div>

```bash
harness run "A booking site for an independent yoga studio"
```

One command takes a request from an interview with you to a reviewed, tested, secured and deployable product. It runs on the `codex` and `claude` command-line tools with your own subscriptions, everything at high effort.

---

## Contents

- [Why this exists](#why-this-exists)
- [The team](#the-team)
- [What a run does](#what-a-run-does)
- [Quick start](#quick-start)
- [Modes](#modes)
- [Commands](#commands)
- [How it gets better](#how-it-gets-better)
- [Skills](#skills)
- [Project layout](#project-layout)
- [Testing the harness](#testing-the-harness)
- [Cost and limits](#cost-and-limits)

---

## Why this exists

Most products built by AI agents look the same and break in the same places. This harness is built around four ideas that push against that.

| | |
|---|---|
| **Design from evidence** | Designers reuse existing evidence and study at most three relevant live products when needed. Existing apps retain their design language unless a redesign is requested. Every screen then passes a slop check that knows the tells of generic AI-made design. |
| **Understand before changing** | On an existing codebase, the engineers first build a knowledge base: the code divided into areas, each surveyed in depth, plus how it is deployed, tested and secured. Everyone works from that map. |
| **A director who decides** | One agent owns the requirements, reviews every phase, accepts or rejects the product against them, and makes the release call. Work that is not good enough goes back to the role that can fix it. |
| **A team that learns** | After every run, a retrospective turns what reviews, QA and security found into lessons each role reads before its next job. Your feedback is kept word for word. |

---

## The team

```mermaid
flowchart TD
    Owner(["You, the owner"])
    Director["Director<br/>product and project manager"]
    Owner <--> Director

    subgraph Business["Business"]
        MR["Market researcher"]
        MK["Marketing lead"]
        SA["Sales lead"]
    end

    subgraph Design["Design"]
        UX["UX designer"]
        SD["Staff product designer"]
    end

    subgraph Engineering["Engineering"]
        PE["Principal engineer"]
        SE["Staff engineer"]
        SR["Senior engineers<br/>several in parallel"]
        PE --> SE --> SR
    end

    subgraph Assurance["Quality, security, delivery"]
        PQ["Principal QA"]
        SQ["Staff QA"]
        SEC["Security engineer"]
        PL["Staff platform engineer"]
    end

    Director --> Business
    Director --> Design
    Director --> Engineering
    Director --> Assurance
```

| Role | Engine | What it does |
|---|---|---|
| **Director** | Codex or Claude Fable | Interviews you, writes the requirements, reviews every phase, accepts or rejects the product, makes the go / no-go call, runs the retrospective |
| **Market researcher, marketing lead, sales lead** | Codex or Claude Fable | Market and competitor research with sources, positioning, launch plan, sales kit |
| **UX designer** | Claude Opus | Studies real products in the industry, then flows, wireframes, content and the screen specification |
| **Staff product designer** | Claude Opus | Three distinct coded directions, the design system, tokens, prototype, and design QA of what was built |
| **Principal engineer** | Claude Opus | Architecture, scalability and technical decisions; leads the survey of an existing codebase |
| **Staff engineer** | Claude Opus | Surveys codebase areas, plans parallel work, reviews every task before it merges, integrates the build |
| **Senior engineers** | Claude Opus | Build each task test-first, each in its own git worktree |
| **Principal QA and staff QA** | Claude Opus | Test strategy and gates; tests at every level, real-browser testing, verification of the whole product |
| **Security engineer** | Claude Opus | Threat model, code and deployment review, research into what is being exploited right now |
| **Staff platform engineer** | Claude Opus | Chooses hosting, builds CI/CD and infrastructure, deploys once go-live is approved |

Run `harness team` to see every role with its skills.

---

## What a run does

```mermaid
flowchart LR
    A["Survey<br/>existing code"] --> B["Interview"]
    B --> C["Research<br/>and PRD"]
    C --> D["Design"]
    D --> E["Architecture<br/>and plan"]
    E --> F["Build"]
    F --> G["Verify"]
    G -- "fix tasks" --> F
    G --> H["Launch<br/>material"]
    H --> I["Release"]
    I --> J["Retrospective"]
    J -. "lessons" .-> A
```

| # | Phase | What happens |
|---|---|---|
| 1 | **Survey** | Only when the folder already has code. The principal engineer divides the codebase into areas, staff engineers survey them in parallel, platform, QA and security map deployment, testing and security, and the director is briefed. Later runs refresh only what changed. |
| 2 | **Interview** | The director researches the industry, then asks you its questions in the terminal. |
| 3 | **Research and PRD** | Market research, the requirements, a challenge of those requirements by engineering and UX, positioning. |
| 4 | **Design** | Study of real sites, UX and wireframes, three coded directions, your choice, design system and prototype, screen specification. |
| 5 | **Architecture and plan** | Architecture, test strategy, threat model, deployment plan, and a task graph for parallel work. |
| 6 | **Build** | Tasks run in parallel worktrees. Each is code-reviewed before it merges. |
| 7 | **Verify** | QA, security and design QA examine the whole product. The director accepts it or sends fix tasks back, and it is verified again. |
| 8 | **Launch material** | Launch plan and sales kit. |
| 9 | **Release** | Delivery pipeline, deployment security review, go / no-go, your approval, deploy, live smoke test. |
| 10 | **Retrospective** | The director turns what happened into lessons the team keeps. |

The work happens on a branch named `harness/<run-id>`, so your own branch is never touched. Task worktrees use separate branches named `harness-tasks/<run-id>/<phase>/<task-id>` to avoid Git ref collisions. Resuming an older run reuses any existing task branches and worktrees. The team's documents are written to `docs/`, or to `docs/team/` when the product already has a `docs` folder.

---

## Quick start

**You need:** Node 20 or newer, git, the [`claude`](https://claude.com/claude-code) CLI logged in, and the `codex` CLI logged in. Codex is optional: without it the director runs on Claude Fable.

```bash
git clone https://github.com/Tanmoy037/agent-harness.git
cd agent-harness

# browser tooling for the designers and QA (uses the Chrome already installed)
(cd tools && npm install)

# check that everything the team needs is in place
node bin/harness.mjs doctor

# optional: make `harness` available everywhere
npm link
```

Then, from the folder of any product, new or existing:

```bash
harness run "what you want built"
```

The harness asks how the team should work (see [Modes](#modes)), the director interviews you, and the run begins. Press Ctrl-C at any time; `harness resume` continues from the first unfinished step.

---

## Controlling time, usage, and ongoing work

The specialist team stays intact. Assignments now inspect existing work first, use short handoffs and checkpoints, and have bounded execution windows. Existing products use their current design system; `--redesign` explicitly enables new visual directions. A new product can still receive three design directions.

From another terminal in the product folder, you can redirect or pause the active team:

```bash
harness steer "Keep the existing design. Focus on CSV export and its tests."
harness pause
harness resume
```

`steer` stops active agent processes and restarts unfinished assignments with the instruction, existing files, and saved session or checkpoint. Completed steps are retained. This is interrupt-and-resume, not text injected into an already running model turn. It does not roll back edits or automatically invalidate completed phases; for a new request affecting finished work, complete or pause the current work and explicitly start a new run. Instructions sent to a stopped run are applied on resume. Use `--run <id>` to address an older run, or `--project <dir>` from another folder. Feedback at interactive approval prompts still uses the prompt itself.

Repeating `harness run "the same request"` continues the latest unfinished matching run, including failed runs. If the latest matching run is already complete, it is reported as complete without starting again. A different request cannot silently restart unfinished work: use `harness resume`, `harness steer`, or explicitly `harness run "new request" --new-run`. `harness survey` reuses an unchanged map; `--survey always` explicitly rebuilds it. Only one harness process may operate on a product at a time.

Session IDs are saved as soon as they arrive. Reports and session IDs can also be recovered from transcripts after a hard interruption. Agents checkpoint completed files, checks, and next actions under `.harness/runs/<id>/checkpoints/`. An interrupted step resumes its bounded session; a new assignment or oversized session starts with the handoff and existing files instead of carrying a huge transcript. Existing deliverables are inspected before being repaired or extended.

Ordinary unfinished work is reported as `in_progress` and gets up to two automatic continuations per assignment invocation, within the same execution cost and time allowance. A genuine `blocked` report parks that task while independent build tasks continue; it does not cancel teammates or count as completion. Once ready tasks finish, a parked task gets one retry if teammates merged new work since it started. Resuming an unfinished task preserves its local changes in a checkpoint commit and merges current integration code into its worktree, resolving conflicts through the staff engineer. Unchanged blockers, dependency deadlocks and exhausted continuations still pause with saved reports; the harness never treats failing acceptance checks as passed.

Task reviewers receive the developer's verification report, current revision and evidence locations. They inspect the changes and run a targeted check, reusing reliable results for unchanged code rather than automatically repeating every install, build and test. Missing, stale or contradictory evidence must be checked again. Follow-up reviews focus on requested fixes; full integration and release gates remain required.

Default execution budgets:

| Control | Default |
|---|---:|
| Assignment / survey timeout | 20 / 10 minutes |
| Claude turn and output cutoffs | Disabled by default; opt-in |
| Claude automatic context compaction | 100,000 tokens |
| Hard context cutoff | Disabled by default; opt-in |
| Wall time per run or resume invocation | 90 minutes |
| Reported Claude API-equivalent usage per invocation | $30 |
| Survey areas / rounds | At most 4 / 1 |
| Nested Claude subagents | Disabled |

Claude compacts context automatically instead of stopping routine work at arbitrary turn or output thresholds. Time and reported-cost safeguards remain enabled. An explicit local assignment limit stops new launches but allows already-running colleagues to finish and save their results; it no longer cancels the whole team. Owner stops and execution-wide limits still stop all agents. A budget stop preserves progress and requires an explicit resume. Configure the limits below or override a run:

```bash
harness resume --max-cost 15 --max-minutes 45 --step-minutes 12 --max-turns 30
```

CLI budget overrides are saved for that run. Each explicit resume gets a new execution allowance. Set `--max-cost 0` or `--max-minutes 0` to disable that execution limit. `--max-turns N` applies to work, reviews, and surveys; `--max-turns 0` clears saved turn caps for all three. A running process keeps its loaded settings, so restart it once with Ctrl-C and `harness resume --max-turns 0` to adopt this policy. Model choices and effort remain in `team/roles.json`.

Cost totals count the highest reported cumulative cost for each Claude session once, including resumed sessions. Old transcript-backed runs are reconciled on load; old historical `memory/metrics.jsonl` snapshots are not rewritten. These are API list-price estimates, not subscription charges or a measurement of remaining five-hour quota. Cost guards use completed result events, so simultaneous in-flight work can exceed the threshold before stopping. Opt-in turn/context/output guards act on emitted Claude messages, so an individual model response can overshoot a limit. Codex currently has time and interruption controls, not Claude's token or cost guards. A killed process without a final usage report can leave usage incomplete until its session reports again.

This approach follows Anthropic's guidance on [incremental work with persistent progress records](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) and [small, relevant context with focused specialist handoffs](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents). Savings and output quality still need measurement on real projects; the regression tests exercise orchestration without consuming model quota.

---

## Modes

Nothing about how the team works is fixed. You choose at the start of each run; flags skip the questions and `--defaults` reuses your saved choices.

| Mode | Flag | Choices |
|---|---|---|
| Who is the director | `--director` | `codex` · `claude` (Fable) |
| Your approval points | `--approvals` | `design-golive` (default) · `every-phase` · `golive-only` · `autonomous` |
| Agent access to your machine | `--access` | `guarded` (default) · `bypass` · `strict` |
| What is being built | `--type` | `web-app` · `marketing-site` · `mobile-app` · `backend` |
| Codebase survey | `--survey` | `auto` (default) · `always` · `never` |
| Engineers in parallel | `--engineers` | `1` to `8` |
| Business specialists | `--business` | `true` · `false` |

<details>
<summary><b>What the access modes mean</b></summary>

<br>

In every mode, agents cannot use `sudo`, and Claude roles cannot read your SSH, cloud or CLI credential files. Pushing, publishing and deploying stay blocked until go-live is approved, by you or, in `autonomous`, by the director. That lock has three layers, so it does not depend on an agent spelling a command the expected way:

- **No credentials in the environment.** Cloud, registry and git-host variables (`AWS_*`, `GH_TOKEN`, `VERCEL_TOKEN`, `KUBECONFIG`, `SSH_AUTH_SOCK` and the like) are removed from every agent's environment. Only the approved deploy step gets your full environment.
- **No git push.** Every push URL is rewritten to a scheme git cannot use, so `git push`, `sh -c "git push"` and a script that pushes all fail the same way.
- **Deny rules** for deploy and publish commands (`vercel`, `terraform apply`, `kubectl apply`, `npm publish` and more), applied in every Claude permission mode.

Codex roles only research and write documents, so they run in Codex's workspace sandbox in every mode, never with full access. The sandbox limits what they can write, not what they can read.

| Mode | Behaviour |
|---|---|
| `guarded` | Claude's automatic permission mode: routine work runs, risky actions are refused |
| `bypass` | No permission checks beyond the rules above. Fastest; an agent mistake can still change anything on this machine your account can write |
| `strict` | File edits plus a fixed list of commands. Safest; agents are blocked more often |

</details>

<details>
<summary><b>What the approval modes mean</b></summary>

<br>

| Mode | You approve |
|---|---|
| `design-golive` | The design direction, and anything that deploys or publishes |
| `every-phase` | The requirements, the design, the architecture and the release |
| `golive-only` | Only what deploys or publishes |
| `autonomous` | Nothing. The director makes every call, including deploying |

When you give feedback at an approval point, the director turns it into revision instructions for the right roles, and your words are stored in the team's memory.

</details>

---

## Commands

| Command | What it does |
|---|---|
| `harness run "<request>"` | Start a run in the current folder |
| `harness resume [run-id]` | Continue a paused, interrupted or failed run |
| `harness status` | Phase, steps, time and cost of the latest run |
| `harness survey` | Map an existing codebase into the knowledge base, nothing else |
| `harness ask <role> "<task>"` | Give one task to one team member |
| `harness team` | List roles, engines and skills (`team build` rebuilds role folders) |
| `harness skills list` | Every installed skill and who carries it (`install`, `audit`) |
| `harness memory [scope]` | What the team has learned (`memory forget <id>` retires a lesson) |
| `harness stats` | Quality trend across runs |
| `harness retro [run-id]` | Run the retrospective for a run that did not reach it |
| `harness doctor` | Check the CLIs, logins and tools |

Useful flags: `--project <dir>` to work on another folder, `--from <phase>` and `--until <phase>` to run part of the pipeline, `--quiet` to hide live activity, `--no-interactive` to pause at approval points instead of prompting.

---

## How it gets better

```mermaid
flowchart LR
    R["Run"] --> F["What reviews, QA and<br/>security actually found"]
    Y["Your words at<br/>approval points"] --> M
    F --> X["Director retrospective"]
    X --> M[("Team memory")]
    M --> N["Every agent's<br/>next assignment"]
    N --> R
```

- **Lessons per role, team lessons, your preferences and product facts** are plain JSON-lines files under `memory/`, with product facts under `<product>/.harness/memory/`. They are placed in every agent's assignment.
- **Only two things write lessons:** your own words at an approval point, stored verbatim, and the director's retrospective, which works from the factual record of the run.
- **A lesson seen again is counted, not duplicated,** so confirmed lessons rise to the top. Wrong ones are retired.
- **The design reference library and direction log** grow with every product, so later products start from more evidence and do not converge on one look.
- **A recurring procedure can become a learned skill** in `skills/learned/`. You are asked first when you are at the terminal.
- **`harness stats`** shows first-pass approval rates, verification rounds and blockers for each run.

Everything the team learns is a file you can read, edit or delete, and it is committed to this repository's history.

---

## Skills

Each role carries its own curated set, visible only to that role's sessions.

| Folder | Count | What it holds |
|---|---|---|
| `skills/vendor/` | 160 | Open-source skills, copied unmodified at a pinned commit, with their licences |
| `skills/custom/` | 31 | Written for this team where no adequate open-source skill existed |
| `skills/learned/` | grows | Written by the team after retrospectives |

<details>
<summary><b>Skills written for this team</b></summary>

<br>

| Area | Skills |
|---|---|
| Design | `reference-site-study` · `design-reference-sources` · `design-direction` · `slop-check` · `design-handoff` · `design-qa-loop` · `design-house-rules` · `wireframe-spec` |
| Engineering | `codebase-survey` · `working-in-existing-code` · `task-breakdown` · `build-vs-buy` · `capacity-and-scalability` · `product-flow-docs` · `implementing-designs` |
| QA | `regression-impact-map` · `quality-gates` · `bug-report` · `browser-testing` |
| Security | `authz-review` · `threat-intel-sweep` |
| Platform | `platform-selection` · `production-readiness` · `release-and-rollback` |
| Director | `owner-interview` · `acceptance-review` · `go-no-go` · `team-coordination` · `retrospective-lessons` · `risk-register` |
| Business | `evidence-based-research` |

</details>

`team/roles.json` assigns skills to roles; run `harness team build` after editing it. `harness skills audit` scans every skill for patterns worth a human look.

The team handbook (`team/handbook.md`) puts the team's rules above any skill: no sign-ups, no installing by piping a download into a shell, no telemetry, no skipping confirmations.

Third-party skills remain under their own licences (MIT, Apache-2.0, CC BY 4.0 and CC BY-SA 4.0). Sources, commits and licences are listed in [`skills/THIRD_PARTY.md`](skills/THIRD_PARTY.md), with thanks to their authors.

---

## Project layout

```
bin/harness.mjs          entry point
src/                     orchestrator: modes, permissions, runners, phases, memory
team/roles.json          roles, engines and skill assignments
team/prompts/            instructions for each role
team/handbook.md         the rules every role shares
skills/                  vendor, custom, learned
tools/site-study.mjs     captures a page at desktop and phone widths and measures
                         its fonts, colours and spacing
memory/                  what the team has learned (created on first use)
build/                   generated per-role folders (not committed)
```

In a product folder the harness keeps `.harness/` for run state, transcripts, worktrees and product memory. It is excluded from git locally and never enters your product's history.

<details>
<summary><b>Configuration</b></summary>

<br>

Optional settings go in `harness.config.json` at the root:

```json
{
  "options": {
    "stepTimeoutMin": 20,
    "surveyTimeoutMin": 10,
    "maxTurns": 0,
    "surveyMaxTurns": null,
    "decisionMaxTurns": null,
    "autoCompactTokens": 100000,
    "maxContextTokens": 0,
    "maxOutputTokens": 0,
    "maxRunCostUsd": 30,
    "maxRunMinutes": 90,
    "allowSubagents": false,
    "reviewRounds": 2,
    "verifyLoops": 3,
    "maxAreas": 4,
    "surveyRounds": 1
  }
}
```

Models are set in `team/roles.json` under `engines`. The Codex model is left unset so that it follows your own Codex configuration.

</details>

---

## Testing the harness

```bash
npm test
```

runs unit tests and a full pipeline with stand-in agents (`HARNESS_FAKE_AGENTS=1`). No model is called, but git, worktrees, merge conflicts, review loops, approval pauses, resume and memory are exercised for real. The tests use temporary plugin-build and memory directories so they do not rebuild an active team's plugins. They also use their own git config, so commit signing and global hooks on your machine do not affect them (and never ask for your key).

<details>
<summary><b>Commit signing</b></summary>

<br>

The team's commits follow your git config: if you sign commits, they are signed. Signing that needs a person (a hardware key, a 1Password, Secretive or fingerprint prompt) cannot complete while nobody is at the keyboard, so `HARNESS_GIT_SIGN` decides what happens then:

| Value | Behaviour |
|---|---|
| `auto` (default) | Sign when configured; if signing fails, commit unsigned on the run branch and say so once |
| `require` | Sign, and stop the run if signing fails |
| `off` | Never sign the team's commits |

</details>

<details>
<summary><b>Agent processes</b></summary>

<br>

Each agent runs in its own process group. When it finishes, times out or the run is interrupted, the dev servers, browsers and test runners it started stop with it, so ports are freed and nothing keeps running after the harness exits.

</details>

---

## Cost and limits

A full run is many long sessions at high effort. Parallel engineers multiply the rate at which your Claude subscription limit is used. If a limit is hit, the run pauses and `harness resume` continues it later.

On a very large codebase, the survey goes deep where your request lands and gives an overview elsewhere. Run `harness survey` again with a different request to deepen other areas.
