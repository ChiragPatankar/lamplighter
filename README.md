# 🏮 Lamplighter

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=ChiragPatankar_lamplighter&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=ChiragPatankar_lamplighter)
[![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=ChiragPatankar_lamplighter&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=ChiragPatankar_lamplighter)
[![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=ChiragPatankar_lamplighter&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=ChiragPatankar_lamplighter)
· Target repo (ChiragPatankar/ramda): [![Target repo Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=ChiragPatankar_ramda&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=ChiragPatankar_ramda)

**Lamplighter migrates your codebase while you sleep, one file at a time, and you wake up to a map of everything it lit.**

Before electricity, lamplighters walked the streets at night and lit the lamps one by one. Lamplighter does the same for a codebase: overnight, a crew of AI agents migrates it from JavaScript to TypeScript, one file at a time, and every file is checked before it counts as lit.

Built for the [Night Shift hackathon](https://wemakedevs.org/hackathons/nightshift) (WeMakeDevs × Sonar × Future AGI).

> 🚧 Work in progress: being built during the hackathon, Dec 17–23, 2026.

## The crew

| Agent | Role |
|---|---|
| **Surveyor** | Maps how files depend on each other and plans the night's order |
| **Lamplighter** | Runs Tirion headless to migrate one file, and to fix SonarQube's findings on it |
| **Inspector** | Type check, tests, no suppressions: checks every migration and every SonarQube fix |
| **Saboteur** | Tries to prove the old and new file behave differently |
| **SonarQube Watch** | Pushes lit files in batches to a work branch and its pull request, reads SonarQube's findings on exactly those files, hands them back to Tirion, and moves the main branch forward only over what SonarQube passed |
| **Night Clerk** | Saves checkpoints, commits, keeps held files' last attempts as patches, records lessons, writes the dawn briefing and the Morning Ledger |

## How it works

1. The **Surveyor** plans the night: every `.js` file under `include`, leaves first, so a file is migrated after the files it imports.
2. For each file, an Omega workflow runs four steps, checkpointed after each one: the **Lamplighter** runs Tirion headless to migrate it, the **Inspector** checks the result, the **Saboteur** attacks it with property tests (old vs new), and the **Night Clerk** commits it (lit) or resets the tree (retry, then held).
3. A failure teaches the Night Clerk a lesson, kept in Omega memory; later files are given the lessons that match them.
4. With `--push`, the **SonarQube Watch** pushes in batches to a work branch, opened as one pull request that SonarQube analyzes, hands SonarQube's findings back to Tirion, and moves the main branch forward only once SonarQube has passed the work.
5. Pull the plug at any point: the ledger and checkpoints are written atomically, and the next start resumes the file in flight at the step it was on.
6. When the shift ends normally, the Night Clerk writes the dawn briefing, the Morning Ledger (`runs/morning-ledger.html` and `.md`) and the Lamplighter Gazette (`runs/morning-gazette.html`) show the night, and with `--push` the morning report goes up as a comment on the night's pull request (see [The morning report](#the-morning-report)).

## The morning report

The morning report comes in three parts. Every number in them comes from the ledger and the night log, never from a model, and each says as plainly what went wrong as what went right: held files, SonarQube findings left for a human, work waiting in the pull request, and every restart.

- **The dawn replay.** In the 3D city, "▶ Replay the night" (or `#replay` at the end of the page's URL) plays the night in 20 to 30 seconds. The sky moves from deep night to first light as the windows light up; every restart in the log is a power cut, when the whole city goes dark for a moment at the time it happened; a held window flickers when the replay reaches it; and a caption at the bottom tells each moment, e.g. `02:40 · SonarQube found 2 issues in batch 4 — Tirion fixed both`. The slider has a red mark at each power cut and a green one at each merge.
- **The Lamplighter Gazette.** `runs/morning-gazette.html`, written with the Morning Ledger and linked from it, is the night as an old newspaper's front page: a headline picked from the night's numbers, "What went wrong" first, the dawn briefing as the lead story, the quality gates as the weather, SonarQube's beat, the Night Clerk's lessons, held files in the classifieds with the command to pick up Tirion's last attempt, and the night's receipt. It needs no script or network, reads on a phone and prints on one page.
- **The pull request comment.** When a shift ends normally and the Watch has a pull request for the night, the Night Clerk posts one comment on it with `gh` (so GitHub emails it to you): the dawn briefing, the tally, what was merged and what waits, what went wrong, and a checklist of the waiting files. It also adds a "Last night" section to the pull request's description. The ledger records the post, so a restart never posts the same shift twice, and `gh` failing is logged and never stops the briefing or the Morning Ledger.

## The dawn briefing

At the end of a shift that ends normally (all files done, `--max-files` or `--hours` reached; not after a crash or Ctrl-C), the Night Clerk writes a short morning note for the team, shown at the top of the Morning Ledger: on the dashboard, as a one-line teaser on the 3D city's overlay card, and at the top of `runs/morning-ledger.md`.

1. It gathers the facts from the report, with no model involved: files lit, held, deferred and planned, hours worked, restarts survived, the Saboteur's results, SonarQube's findings found and fixed and the quality gate, lessons learned, held files grouped by the check that stopped them, and the learning curve's first and last hour.
2. An Omega agent (the model in `LAMPLIGHTER_MODEL`, at most 90 s) turns them into 3 to 5 plain sentences: what got done, what needs you and why, what the crew learned. `<think>` blocks from local models are removed.
3. The numbers check: the note may only use numbers that are in the facts. A note with any other number, an emoji, or an agent that fails or times out is replaced by a template written from the same facts. Which one was used is recorded (`source: "agent"` or `"template"`).

The briefing is kept in `state/briefing.json`; `tsx src/cli.ts ledger` reuses it without asking the agent again.

## Held files keep Tirion's last attempt

Before the tree is reset after a file's last failed attempt, the Night Clerk saves Tirion's work as a patch (the working tree against HEAD, the new `.ts` file included) in `runs/patches/<path with / as __>.patch`. The ledger records the patch; the dashboard's "Needs a human" table links it, the Markdown ledger too, and the 3D city's window card for a held file shows "Tirion's last attempt": the diff (collapsed) and the command to pick it up, run in the target repo, e.g. `git apply ../lamplighter/runs/patches/source__add.js.patch`.

## Omega traces and Future AGI

The night command sets `OMEGA_TRACE_FILE` to `state/omega-trace.json` unless it is already set, so Omega's runtime records every workflow step, checkpoint, tool call and Night Clerk agent run there. With both `FI_API_KEY` and `FI_SECRET_KEY` set (for example in `.env`), Omega also sends the traces to Future AGI. The dashboard shows how many trace events and workflow checkpoints were recorded, and whether Future AGI tracing was on; the keys are never printed, and Tirion's sandbox gets only the user identity variables, never these keys.

The night log (`runs/night-shift.log`) and `runs/events.jsonl` are meant to be published: they name the target repo by its GitHub name (e.g. `ChiragPatankar/ramda`) and never by an absolute local path.

## The SonarQube Watch

Tirion writes every change, SonarQube checks it, Tirion fixes what SonarQube finds, and nothing reaches the main branch until SonarQube has passed it. The night's work goes to a work branch (`workBranch`, `night-shift` by default), opened as one pull request into the main branch (`branch`) in origin's GitHub repo. SonarQube Cloud's automatic analysis analyzes a pull request within seconds of its opening and after every push to it (it does not analyze plain branches). With `--push`, the Watch closes that loop overnight:

1. After every `batchSize` newly lit files (and at the end of the night) the crew pushes once, to the work branch (`git push origin HEAD:refs/heads/<workBranch>`, never forced), and records the batch (pushed commit, migrated `.ts` paths, time) in the ledger. A rejected push is logged with git's reason, and the batch waits for the next push.
2. After a push, the Watch makes sure the pull request is open: it reuses the open one `gh pr list` finds (after a restart, or from an earlier night) or opens one with `gh pr create`, always in origin's repo, never upstream. Its number is kept in the ledger. `gh` failing or missing is logged and tried again later; an origin that is not on github.com turns merging off for the night, saying why.
3. The crew does not wait: between files, the Watch asks SonarQube (at most once a minute) for the pull request's newest analysis. A batch counts as analyzed once that analysis is of its commit or a later one (SonarQube may skip pushes). After `analysisTimeoutMinutes` its files are marked `unanalyzed`, until a later analysis covers them.
4. For an analyzed batch it reads SonarQube's open findings on exactly the batch's files in the pull request, records each file as `clean` or `issues` in the ledger, and records the pull request's quality gate.
5. A file with findings gets a fix job, run before the next new file: Tirion gets the file and SonarQube's exact findings (rule, line, message) and fixes them without changing behaviour and without any suppression. The Inspector checks the fix (only that file changed, no `NOSONAR` or `@ts-ignore`, typecheck, tests) and the Night Clerk commits it as `lamplighter: fix SonarQube findings in <path>`.
6. The fix goes out with the next push and is checked again: findings gone means `fixed`; still there after `maxFixAttempts` means the file stays lit, with a SonarQube note under "Needs a human". A failed fix also teaches the crew a lesson, so later files avoid the finding.
7. The merge: after every check, and at the end of the night, the newest analyzed batch may go to the main branch only if the pull request's quality gate is `OK`, no file in it or an earlier batch has open findings (with a fix queued, a fix not analyzed again yet, or left for a human), and no earlier batch still waits for an analysis. Then the Watch pushes that batch's commit to the main branch as a fast-forward only (`git push origin <sha>:refs/heads/<branch>`), and logs e.g. `merged batches 3–5 (24 files) into master at abc1234: SonarQube passed them`. Otherwise it logs, once per change, why the main branch waits. A file left for a human keeps every later batch in the pull request; a fast-forward git refuses (someone else moved the main branch) is not tried again, and is left for a human. Once the main branch holds the pull request's head, GitHub marks it merged, and the next push opens a new one.

**Settling.** The first real night showed a treadmill: almost every batch brought a new finding, and each fix only went out with the next batch, which brought new findings of its own, so the main branch never passed again after batch 2 and only 16 of 274 lit files reached it. Now, once `settleAfterBatches` pushed batches (3 by default; 0 turns settling off) wait in the pull request and every blocker is one the crew can clear (a fix to run, a fix to push, an analysis to wait for), the crew stops starting new files: it pushes its fixes right away, waits for SonarQube, fixes again if needed, and merges once SonarQube passes the pull request, for at most 30 minutes and never in the shift's last 10. It does not settle for a file left for a human or a fast-forward git refused, and when the hours are up the end of the night may settle for up to 15 more minutes (it never lights a new file then).

Pending batches, queued fixes, the pull request and a merge under way live in the ledger, written atomically, so a restart carries on without pushing, fixing or merging anything twice, and never merges anything SonarQube has not passed. SonarQube being unreachable (an HTTP error, a network failure, a timeout) is logged and retried later with a growing wait; it never stops the shift. Without `--push` the Watch is off (SonarQube only sees what is pushed). `--no-sonar` turns it off and goes back to the ungated mode: a plain `git push` after every lit file, straight to the branch the target repo has checked out, with no SonarQube check before it.

Settings live in the `sonar` section of `lamplighter.config.json`:

```json
"sonar": { "enabled": true, "host": "https://sonarcloud.io", "projectKey": "ChiragPatankar_ramda", "branch": "master",
           "workBranch": "night-shift", "batchSize": 8, "analysisTimeoutMinutes": 20, "maxFixAttempts": 1,
           "settleAfterBatches": 3 }
```

`branch` is the main branch, where merges go; `workBranch` must be another plain branch name (letters, digits, `.`, `_`, `/`, `-`; no `..`, not starting with `-`). The project is public, so no token is needed; when `SONAR_TOKEN` is set (for example in `.env`), it is sent as a bearer token and never logged. The Morning Ledger shows a "SonarQube clean" tile, "Merged into master: N files · Waiting in the pull request: M files" with a link to the pull request, why anything waits (and `git log origin/<branch>..origin/<workBranch>` to review it) under "Needs a human", the findings fixed overnight by rule, the quality gate, and each file's SonarQube status; the 3D city's window card says whether a lit file is merged or waits, and why.

## Built with

- **[Tirion](https://www.tirioncode.com/)** (Sonar): the main build tool, and the agent that migrates each file at night
- **[Omega](https://github.com/future-agi/omega)** (Future AGI): runs the crew, with checkpoints and memory
- **[SonarQube Cloud](https://sonarcloud.io/)**: quality gate on this repo, and the SonarQube Watch's check on every migrated file
- **Claude Code**: used for planning, research, review and the README's setup notes; Tirion writes the code

## Setup

You need macOS or Linux with Node.js 22.18 or later and git.

1. **Tirion.** Install it and sign in once (see the [quickstart](https://www.tirioncode.com/docs/quickstart/)):
   ```sh
   curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh
   ```
   Lamplighter runs `tirion` from your `PATH`; set `LAMPLIGHTER_TIRION_BIN` to use another path.
2. **A local model for the Night Clerk** (lessons and the dawn briefing), free and keyless:
   ```sh
   brew install ollama && brew services start ollama   # or see ollama.com for Linux
   ollama pull qwen3:8b
   ```
3. **The target repo.** Fork a JavaScript repo you may change (this one uses [ramda](https://github.com/ChiragPatankar/ramda)) and clone it next to this folder, so it sits at `../ramda`. Add a `tsconfig.json` and a `typecheck` script so `.js` and `.ts` files can live side by side (see the fork's commit `8cc66bb`), then run `npm install` in it.
4. **SonarQube Cloud and GitHub's CLI.** Sign in with GitHub at [sonarcloud.io](https://sonarcloud.io/), import the fork and keep automatic analysis on, so every pull request is analyzed. Install [`gh`](https://cli.github.com/) and run `gh auth login` once: the Watch opens the night's pull request with it (set `LAMPLIGHTER_GH_BIN` to use another path).
5. **Lamplighter itself:**
   ```sh
   git clone https://github.com/ChiragPatankar/lamplighter && cd lamplighter
   npm install
   cp .env.example .env    # optional: other model, SonarQube token, Future AGI keys
   ```
   Then edit `lamplighter.config.json`: `repo`, the `include` and `exclude` folders, the target's `typecheck`, `test` and `saboteur` commands, and `sonar.projectKey`, `sonar.branch` and `sonar.workBranch`.

## Run it

Try three files first. State and logs go under `state/trial`, so your real night starts fresh:

```sh
npx tsx src/cli.ts night --max-files 3 --state-dir state/trial/state --runs-dir state/trial/runs
```

The real night, pushing to the target repo's work branch so the SonarQube Watch can work (the main branch moves only once SonarQube passes it), with `caffeinate` keeping a Mac awake:

```sh
caffeinate -dims npm run night -- --push --hours 7.5 --pace-seconds 45
```

- **Pull the plug.** Kill it at any point (`pkill -9 -f "src/cli.ts night"`, or close the terminal) and run the same command again. The log shows `stopped a leftover Tirion` and `resumed <file> at step <n>`; finished files are not redone.
- **Watch it.** `npx tsx src/cli.ts status` shows progress; the log is `runs/night-shift.log`.
- **In the morning.** Open `runs/morning-ledger.html` (the 3D city, with the dashboard behind its button) or read `runs/morning-ledger.md`. To redraw it: `npx tsx src/cli.ts ledger`.

## Run it every night

On macOS, a launchd agent starts the shift at 23:00 every night: `npm run night -- --hours 7 --push` in the lamplighter folder, with its output in `runs/nightly.out.log` and `runs/nightly.err.log`.

```sh
sh scripts/nightly/install.sh              # fills in this folder and node's, copies it to ~/Library/LaunchAgents, loads it
sh scripts/nightly/install.sh --uninstall  # unloads and removes it
```

The template, `scripts/nightly/com.lamplighter.nightly.plist`, holds placeholders (`__LAMPLIGHTER_DIR__`, `__NODE_BIN_DIR__`) that the script fills in; the Mac has to be awake at 23:00.

On Linux, the same with cron (`crontab -e`), with your own paths:

```cron
0 23 * * * cd /path/to/lamplighter && PATH=/path/to/node/bin:$PATH npm run night -- --hours 7 --push >> runs/nightly.out.log 2>> runs/nightly.err.log
```

## License

MIT
