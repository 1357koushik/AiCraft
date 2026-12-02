# Contributing to AiCraft

Thanks for taking the time to help. This guide covers how to report a problem, how to propose a change, and what a pull request needs before it can be merged.

If you are new here, read the README, then the "Known issues" section of [docs/STATUS.md](docs/STATUS.md). Most open work is listed there with the run that showed it.

## Ground rules

- The bot plays by survival rules. A change must not make a task pass by using commands, creative mode, operator powers or server plugins on the bot's behalf. Test setup may use commands before measuring starts, and timed world events may be declared in a task file, but the bot itself never does.
- "It ran without an error" is not success. A skill checks its own result in the game (inventory, blocks, position) and says what it found.
- A behaviour change is shown on a real server, not only in unit tests. See "Live tests" below.
- Survival emergencies (lava, drowning, falls, explosions) take priority over whatever task is running. Do not weaken that ordering.
- Be kind. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting a bug

Open an issue with the "Bug report" form. Useful reports include:

- the request you gave, or the plan or task file you ran
- the world seed, if you used the test harness
- what you expected and what happened instead
- the run folder from `logs/runs/<runId>/`, or at least `verdict.json` and the end of the bot's log
- your Node.js, Java and Minecraft server versions

Search the existing issues first. If one matches, add your run to it instead of opening a new one.

Do not report security problems in a public issue. See [SECURITY.md](SECURITY.md).

## Suggesting a feature or a new task

Open an issue with the "Feature or task request" form. Describe the request a player would type ("build a snow golem", "keep the furnace fuelled"), what counts as done, and how the server could check it. A request that the server can judge is far easier to build and to accept.

Larger changes, such as a new layer, a new kind of done-condition or a change to the LLM brief, should be discussed in an issue before you write the code.

## Setting up

```bash
git clone https://github.com/<you>/AiCraft.git
cd AiCraft
npm install
npm test
npm run typecheck
```

For live tests you also need Java 21 and the official Minecraft 1.21.6 server jar at `server/server.jar`, with `server/eula.txt` set to `eula=true` once you have read and accepted the Minecraft EULA. Brain and chat tests also need an LLM key; see the README.

## Making a change

1. Fork the repository and create a branch from `main` with a short descriptive name, such as `fix-give-pickup-range` or `add-tend-furnace-skill`.
2. Keep the change focused. One fix or one feature per pull request is easier to review and to revert.
3. Follow the code style already in the file you are editing. The project uses strict TypeScript; `npm run typecheck` must pass.
4. Add or update unit tests in `tests/` for new logic. Tests use vitest and plain objects for the bot; see `tests/skill_contract.test.ts` and `tests/standing_orders.test.ts` for the pattern.
5. Run the live tests that cover your change (below).
6. Update [docs/STATUS.md](docs/STATUS.md) when a result changes, with the numbers from your runs.

### Writing a skill

Skills live in `src/skills/` and follow the contract in `src/skills/contract.ts`:

- arguments are checked with a zod schema
- `check` says, cheaply and without side effects, whether the skill can run now, and why not
- `run` does the work, then reads the game to confirm the result
- a failure returns a cause from the fixed list (`missing_item`, `unreachable`, `blocked` and so on) and, where it helps, a `fix` the LLM can act on
- the skill stops promptly when its `AbortSignal` fires

Register the skill in `src/skills/registry.ts` only once it has passed its live test.

### Live tests

The harness starts a fresh seeded server for each run, runs the setup, measures the bot and writes a verdict judged only from server-side evidence.

```bash
npm run plan -- scenarios/plans/<file>.json --seeds 20261109,7,42   # a skill with hand-written steps
npm run brain -- scenarios/brain/<file>.json --seeds 20261109,7,42   # a request through the LLM
npm run companion:test -- scenarios/companion/<file>.json   # an owner speaking in chat
```

Changes that affect behaviour should pass on all three seeds (20261109, 7 and 42). If a run fails, find the cause in its run folder before changing anything. Do not loosen an expectation to make a failing run pass; if the expectation itself was wrong, say why in the pull request.

## Commit messages

Write the title as a plain English sentence that says what changed, for example:

- `Add a water bucket clutch to the fall reflex`
- `Fix the shelter check for blocks placed against slabs`
- `Keep beds out of the default store list`

Do not use conventional commit prefixes such as `feat:`, `fix:`, `chore:` or `refactor(...)`. Add a body when the reason for the change is not obvious from the title.

## Pull requests

Before opening one:

- [ ] `npm test` and `npm run typecheck` pass
- [ ] the change has unit tests for new logic
- [ ] the live tests that cover it pass on the three seeds, or the pull request explains why they cannot
- [ ] STATUS.md is updated if a result changed
- [ ] the change does not make the bot use commands or other help to pass

In the description, say what the change does and why, link the issue it closes (`Closes #123`), and paste the verdict lines of the live runs you did. Draft pull requests are welcome for early feedback.

A maintainer will review it. Expect questions about how a result was checked; that is the part of a change that matters most here. Pull requests are merged once review comments are resolved and the checks pass.

## Issue labels

| Label | Meaning |
| --- | --- |
| `bug` | something works incorrectly |
| `enhancement` | a new skill, request type or capability |
| `good first issue` | small and well described, suitable for a first contribution |
| `help wanted` | open for anyone to take |
| `needs reproduction` | the report needs a run folder or steps before work can start |
| `harness` | the test server, the judge or the runners |
| `documentation` | documentation only |

To take an issue, leave a comment so others know it is being worked on.

## Questions

Open an issue and add the `question` label, or start a discussion if Discussions are enabled on the repository.
