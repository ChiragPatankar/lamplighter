# 🏮 Lamplighter

**Lamplighter migrates your codebase while you sleep, one file at a time, and you wake up to a map of everything it lit.**

Before electricity, lamplighters walked the streets at night and lit the lamps one by one. Lamplighter does the same for a codebase: overnight, a crew of AI agents migrates it from JavaScript to TypeScript, one file at a time, and every file is checked before it counts as lit.

Built for the [Night Shift hackathon](https://wemakedevs.org/hackathons/nightshift) (WeMakeDevs × Sonar × Future AGI).

> 🚧 Work in progress: being built during the hackathon, Dec 17–23, 2026.

## The crew

| Agent | Role |
|---|---|
| **Surveyor** | Maps how files depend on each other and plans the night's order |
| **Lamplighter** | Runs Tirion headless to migrate one file |
| **Inspector** | Type check, tests, and SonarQube: no new issues allowed |
| **Saboteur** | Tries to prove the old and new file behave differently |
| **Night Clerk** | Saves checkpoints, records lessons, writes the Morning Ledger |

## Built with

- **[Tirion](https://www.tirioncode.com/)** (Sonar): the main build tool, and the agent that migrates each file at night
- **[Omega](https://github.com/future-agi/omega)** (Future AGI): runs the crew, with checkpoints and memory
- **[SonarQube Cloud](https://sonarcloud.io/)**: quality gate on this repo, and the Inspector's check on every migrated file
- **Claude Code**: used for planning, research and review; Tirion writes the code

## Setup

_Coming soon._

## License

MIT
