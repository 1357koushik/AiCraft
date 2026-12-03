# AiCraft

A Minecraft bot that takes requests in plain words, from in-game chat or the console, and carries them out in a normal survival world. An LLM decides what to do next; tested TypeScript skills do the moving, digging, crafting and fighting. Every result is judged by the Minecraft server itself, not by the bot.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Minecraft Java 1.21.6](https://img.shields.io/badge/Minecraft-Java%201.21.6-62b47a.svg)](https://www.minecraft.net/)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)](tsconfig.json)
[![Built on Mineflayer](https://img.shields.io/badge/built%20on-Mineflayer-8a5cf5.svg)](https://github.com/PrismarineJS/mineflayer)

```
<Steve> get me 4 sand
<dragonai> On it: get me 4 sand
<dragonai> Done: get me 4 sand.
<Steve> from now on, always guard me
<dragonai> Standing order: from now on, always guard me. I'll keep doing it between other tasks until you say "stop" while I'm on it, or "cancel orders".
```

The bot plays by survival rules. It never uses commands, creative mode or server plugins to get its work done.

## Why it is built this way

Asking an LLM what to do on every game tick does not work: replies take seconds, cost money, and the world has moved on by the time one arrives. AiCraft splits the work across three speeds:

| Layer | How often | Run by | Job |
| --- | --- | --- | --- |
| Reflexes | 4 times a second | code | get out of lava, swim up, flee a lit creeper, fight what attacks, eat |
| Skills | seconds to minutes | code | one step such as `mine 3 iron_ore` or `guard OwnerPlayer`, checked against the world when it ends |
| Decisions | when something needs deciding | LLM | read a short brief of the situation and choose the next few steps |

Code, not the LLM, decides when a task is finished. The LLM states a condition ("the owner has received 5 oak logs", "a zombie was killed", "it is morning") and code checks it against the game. The design is written up in [docs/ROADMAP.md](docs/ROADMAP.md), the full vanilla survival catalogue is in [docs/CAPABILITIES.md](docs/CAPABILITIES.md), and the folder map is in [docs/STRUCTURE.md](docs/STRUCTURE.md).

## Status

The project is in Phase 9 (Hardening). Checks below run on fixed world seeds (20261109, 7 and 42) against a real 1.21.6 server and pass only if the server's own evidence agrees. [docs/STATUS.md](docs/STATUS.md) has every result with pass rates and known limits.

| Phase | What it covers | State |
| --- | --- | --- |
| 0 | The judge: reads the server over RCON, a datapack and the stats files | done |
| 1 | Skills: craft, mine, chop, smelt, store, place, equip, eat, reflexes | done |
| 2 | The LLM decision loop | done |
| 3 | Getting any item, exploring (up to 2048 blocks, boats), remembering places | done |
| 4 | Working with an owner: chat, a task queue, follow, give, guard, standing orders | done (except friends/pets lists) |
| 5 | Staying alive: nights, food, armor, death recovery, branch mining, combat LOS | done (lifetime `guard_night` 20/42, 6/6 since the Wave 2 creeper fix; `obtain_diamond_armor` 3/8, passed on every seed) |
| 6 | Building, parametric designs, library smelters, farms, golems, storage sorting | implemented; core and smelter hut plans 3/3 live (`>2,000`-block resume unit-tested) |
| 7 | Trading, enchanting, anvil, loom, brewing, taming, milking, shearing, fishing | implemented; core station, anvil/loom/brewing and animal plans 3/3 live |
| 8 | Nether and End portals, piglin bartering, End crystals, dragon/stronghold skills | **the Ender Dragon killed on all three seeds** (`beat_game_from_end`, server-judged, 0 deaths) from the End arrival with a given enchanted kit, **with mob spawning on** (endermen in the End; each verdict records the game rules); the stronghold reached from the world spawn on two of three seeds under a horizontal check (re-running under a 3D one); portals and bartering in prepared arenas. Not yet from a fresh spawn |
| 9 | Hardening: regression matrix with failure labels, script typecheck, live bugfixes | active (full matrix 55/61 on seed 20261109 only, 2026-12-02; 88 test files / 955 tests green) |

### Results checked by the server

| Request | Result |
| --- | --- |
| "craft a stone pickaxe" from an empty inventory | lifetime 44 of 53 (brain `stone_pickaxe`) |
| "get me 4 sand" / iron ingots from scratch / full diamond armor from iron pickaxes | lifetime 4 of 4 / 5 of 10 / 3 of 8 (each passed on every seed) |
| "give me 5 oak logs" (checked in the owner's inventory) | lifetime 5 of 7 (`bring_logs`) |
| "protect me from zombies" / "guard creeper" / "guard me for the night" | lifetime 31 of 42 (`guard_me`) / 15 of 16 / 20 of 42 (6 of 6 since the Wave 2 creeper fix) |
| Snow and iron golems, 30-block hut build, 41-block smelter hut, crop farm + storage sort | 3 of 3 each (`phase6_*` + brain `build_golems`) |
| Enchanting, smithing netherite, grindstone, anvil, loom, brewing, sheep shear, cow milk, wolf tame | 3 of 3 each (`phase7_interactions`, `phase7_stations_full`, `phase7_animals_trade`) |
| Build/enter Nether portal, piglin barter, activate/enter End portal, End crystal arena | in prepared arenas, with the materials given: lifetime `phase8_end_portal` 7 of 7, `phase8_nether_portal` 6 of 9, `phase8_barter` 4 of 10, `phase8_dragon_crystals` 6 of 14 (3 of 3 since its fix) |
| Regression matrix (`npm run matrix -- --suite quick --seeds 20261109`) | 14 of 14 on 2026-11-29; the latest quick run (`matrix_resume_check_quick`) was 13 of 14 |
| 2 hours of mixed chat requests with two disconnects and two LLM outages | ended alive with every world check passing |

The full list of remaining gaps (including unassisted fresh-spawn End kill, stronghold triangulation, cartography/beacon/lectern/fishing live checks, and >2,000-block resumed builds) is under "Known issues" in [docs/STATUS.md](docs/STATUS.md).

## Getting started

### Requirements

- Node.js 20 or newer
- Java 21, for the test server
- A Minecraft Java 1.21.6 server, either your own or the one the test harness starts
- An API key for an OpenAI-compatible LLM endpoint (the default config uses Google Gemini) or for Anthropic

### Install

```bash
git clone https://github.com/1357koushik/AiCraft.git
cd AiCraft
npm install
```

Set the LLM in `config/config.yaml` (`llm.provider`, `llm.baseUrl`, `llm.model`) and put the key in the environment variable that `llm.apiKeyEnv` names:

```bash
export OPENAI_API_KEY=...        # or ANTHROPIC_API_KEY for provider "anthropic"
```

### Run the bot on your server

Set `server.host`, `server.port` and `agent.owners` (the players allowed to give orders) in `config/config.yaml`, then:

```bash
npm run companion
```

The bot joins as `dragonai`. Owners type requests in chat. These are answered by code at once, with no LLM call:

| Say | What happens |
| --- | --- |
| `stop` | stops the current task or standing order |
| `stop all` | stops everything and clears the queue |
| `pause`, `resume` | holds and continues the current task |
| `status` | what it is doing |
| `what's next?` | the queue |
| `orders`, `cancel orders` | lists or ends standing orders |

Anything else is a task. Lines typed in the console are tasks too.

### Run the tests

```bash
npm test                 # unit tests, no server needed
npm run typecheck        # type-check src/
npm run typecheck:scripts # type-check scripts/
npm run coverage         # verify vanilla registry -> docs/CAPABILITIES.md mapping
```

The live tests start a fresh seeded server for each run. They need Java 21+ and the official 1.21.6 server jar, which is not in the repository: download it from minecraft.net, save it as `server/server.jar`, read the [Minecraft EULA](https://aka.ms/MinecraftEULA) and, if you accept it, create `server/eula.txt` containing `eula=true`. Then:

```bash
npm run plan -- scenarios/plans/stone_pickaxe.json --seeds 20261109,7,42        # skills alone, no LLM
npm run brain -- scenarios/brain/guard_night.json --seeds 20261109,7,42          # one request through the LLM
npm run matrix -- --suite quick --seeds 20261109                                 # cross-family regression matrix
npm run companion:test -- scenarios/companion/chat_queue.json                    # an owner speaking in chat
```

Each run writes `logs/runs/<runId>/` with the verdict, the server log, a timeline of server snapshots, a packet trace, and every LLM prompt and reply.

## How a run is judged

A test passes only on evidence from the server: inventories and positions read over RCON, events from a small datapack (`server-kit/`), the server log, and the world's stats and advancement files. If a command changes the world while the bot is being measured, the run is marked ASSISTED rather than PASS. Events that are part of the test, such as a mob spawning or the bot being killed, are declared in the task file and listed separately in the verdict.

## Project layout

See [docs/STRUCTURE.md](docs/STRUCTURE.md) for the complete folder and module guide.

```
src/skills/            skills the LLM can call, each checking its own result
src/reflexes/          the 4 Hz safety layer
src/brain/             the decision loop, the brief shown to the LLM, done-conditions
src/companion/         chat intake, the task queue, standing orders
src/building/          parametric design compiler, library automation designs, BuildProgress
src/oracle/            the server-side judge
src/harness/           seeded test servers and the plan, brain, companion and matrix runners
scenarios/plans/       skill tests with hand-written steps
scenarios/brain/       single requests judged end to end
scenarios/companion/   chat scenarios, including the soak tests
scenarios/legacy/      legacy v1 task specs
tests/                 grouped unit tests (skills/, brain/, harness/, legacy/, helpers/)
docs/                  STRUCTURE.md, STATUS.md, ROADMAP.md, CAPABILITIES.md, CHARTER.md, ACTION_AUDIT.md
```

## Contributing

Contributions are welcome, from bug reports to new skills. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Issues marked `good first issue` are a good place to begin, and the "Known issues" list in [docs/STATUS.md](docs/STATUS.md) has work that is ready to pick up. The project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).

## Related projects

AiCraft borrows ideas from [Mineflayer](https://github.com/PrismarineJS/mineflayer), [mindcraft](https://github.com/kolbytn/mindcraft) and [Voyager](https://github.com/MineDojo/Voyager). It differs from them mainly in judging every result from the server's side and in never using commands to make a task succeed.

## License

[MIT](LICENSE). Minecraft is a trademark of Mojang Studios; this project is not affiliated with Mojang or Microsoft.
