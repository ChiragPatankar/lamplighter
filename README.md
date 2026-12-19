# 🏮 Lamplighter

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
| **SonarQube Watch** | Pushes lit files in batches, reads SonarQube's findings on exactly those files, and hands them back to Tirion |
| **Night Clerk** | Saves checkpoints, commits, records lessons, writes the Morning Ledger |

## The SonarQube Watch

Tirion writes, SonarQube checks, Tirion fixes. The target repo is connected to SonarQube Cloud with automatic analysis, so every push to GitHub is analyzed within minutes. With `--push`, the Watch closes that loop overnight:

1. After every `batchSize` newly lit files (and at the end of the night) the crew pushes once, and records the batch (pushed commit, migrated `.ts` paths, time) in the ledger.
2. The crew does not wait: between files, the Watch asks SonarQube (at most once a minute) for the branch's newest analysis. A batch counts as analyzed once that analysis is of its commit or a later one (SonarQube may skip pushes). After `analysisTimeoutMinutes` its files are marked `unanalyzed`.
3. For an analyzed batch it reads SonarQube's open findings on exactly the batch's files, records each file as `clean` or `issues` in the ledger, and records the quality gate.
4. A file with findings gets a fix job, run before the next new file: Tirion gets the file and SonarQube's exact findings (rule, line, message) and fixes them without changing behaviour and without any suppression. The Inspector checks the fix (only that file changed, no `NOSONAR` or `@ts-ignore`, typecheck, tests) and the Night Clerk commits it as `lamplighter: fix SonarQube findings in <path>`.
5. The fix goes out with the next batch and is checked again: findings gone means `fixed`; still there after `maxFixAttempts` means the file stays lit, with a SonarQube note under "Needs a human". A failed fix also teaches the crew a lesson, so later files avoid the finding.

Pending batches and queued fixes live in the ledger, written atomically, so a restart carries on without pushing or fixing anything twice. SonarQube being unreachable (an HTTP error, a network failure, a timeout) is logged and retried later with a growing wait; it never stops the shift. Without `--push` the Watch is off (SonarQube only sees what is pushed); `--no-sonar` turns it off and goes back to a push after every lit file.

Settings live in the `sonar` section of `lamplighter.config.json`:

```json
"sonar": { "enabled": true, "host": "https://sonarcloud.io", "projectKey": "ChiragPatankar_ramda", "branch": "master",
           "batchSize": 8, "analysisTimeoutMinutes": 20, "maxFixAttempts": 1 }
```

The project is public, so no token is needed; when `SONAR_TOKEN` is set (for example in `.env`), it is sent as a bearer token and never logged. The Morning Ledger shows a "SonarQube clean" tile, the findings fixed overnight by rule, the quality gate, and each file's SonarQube status.

## Built with

- **[Tirion](https://www.tirioncode.com/)** (Sonar): the main build tool, and the agent that migrates each file at night
- **[Omega](https://github.com/future-agi/omega)** (Future AGI): runs the crew, with checkpoints and memory
- **[SonarQube Cloud](https://sonarcloud.io/)**: quality gate on this repo, and the SonarQube Watch's check on every migrated file
- **Claude Code**: used for planning, research and review; Tirion writes the code

## Setup

_Coming soon._

## License

MIT
