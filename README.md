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

Code, not the LLM, decides when a task is finished. The LLM states a condition ("the owner has received 5 oak logs", "a zombie was killed", "it is morning") and code checks it against the game. The design is written up in [ROADMAP.md](ROADMAP.md), and the full list of what a player can do in the game, which the project works through, is in [CAPABILITIES.md](CAPABILITIES.md).

## Status

The project is in active development. Each line below was run on three fixed world seeds (20261109, 7 and 42) against a real 1.21.6 server, and passed only if the server's own data agreed. [STATUS.md](STATUS.md) has every result with its evidence and the known failures.

| Phase | What it covers | State |
| --- | --- | --- |
| 0 | The judge: reads the server over RCON, a datapack and the stats files | done |
| 1 | Skills: craft, mine, chop, smelt, store, place, equip, eat, reflexes | done |
| 2 | The LLM decision loop | done |
| 3 | Getting any item, exploring, remembering places | done, except travel beyond 256 blocks |
| 4 | Working with an owner: chat, a task queue, follow, give, guard, standing orders | done, except friends and pets lists |
| 5 | Staying alive: nights, food, armor, death recovery, deep mining | mostly done |
| 6 | Building, farms, golems | not started |
| 7 | Trading, enchanting, brewing, taming, redstone | not started |
| 8 | The Nether and the End | not started |

### What works today

| Request | Result |
| --- | --- |
| "craft a stone pickaxe" from an empty inventory | 6 of 6, median 4 LLM calls |
| "get me 4 sand" | 3 of 3 |
| iron ingots from an empty inventory (skills only, no LLM) | 4 of 4 |
| "give me 5 oak logs" (checked in the owner's inventory) | 9 of 9 |
| "protect me from the zombies", "guard me against the creeper" | 3 of 3 each, owner unhurt |
| "kill that zombie" | 3 of 3, one LLM call each |
| "guard me for the night" with 12 mobs over the night | 3 of 3, every mob killed |
| "it's getting dark, get through the night safely" | 3 of 3 (sleeps in a bed) |
| "make me 2 cooked beef" with cows nearby | 3 of 3 |
| 3 diamonds from the surface with an iron pickaxe (skills only, no LLM) | 3 of 3, 4 to 9 minutes each |
| killed in the middle of a task | 3 of 3, walks back, picks up its items, finishes |
| "every night, sleep in your bed" and other standing orders | 3 of 3 |
| 2 hours of mixed requests with two disconnects and two LLM outages | ended alive with every world check passing |

### What does not work yet

- Diamond armor (24 diamonds) and other long obtain chains have not been tried.
- Finding a village: the test seeds put the nearest one 700 to 1,250 blocks away, past the current 256-block search.
- Melee is basic: no critical hits or sprint resets, and no bow.
- Building from a description, farms and golems (Phase 6).
- One guard test is flaky on one seed because the zombies in it do not always leave their pen.

The full list, with causes, is under "Known issues" in [STATUS.md](STATUS.md).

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
npm run typecheck
```

The live tests start a fresh seeded server for each run. They need Java 21 and the official 1.21.6 server jar, which is not in the repository: download it from minecraft.net, save it as `server/server.jar`, read the [Minecraft EULA](https://aka.ms/MinecraftEULA) and, if you accept it, create `server/eula.txt` containing `eula=true`. Then:

```bash
npm run plan -- plans/stone_pickaxe.json --seeds 20261109,7,42           # skills alone, no LLM
npm run brain -- brain_tasks/guard_night.json --seeds 20261109,7,42      # one request through the LLM
npm run companion:test -- companion_tasks/chat_queue.json                # an owner speaking in chat
```

Each run writes `logs/runs/<runId>/` with the verdict, the server log, a timeline of server snapshots, a packet trace, and every LLM prompt and reply.

## How a run is judged

A test passes only on evidence from the server: inventories and positions read over RCON, events from a small datapack (`server-kit/`), the server log, and the world's stats and advancement files. If a command changes the world while the bot is being measured, the run is marked ASSISTED rather than PASS. Events that are part of the test, such as a mob spawning or the bot being killed, are declared in the task file and listed separately in the verdict.

## Project layout

```
src/skills/       skills the LLM can call, each checking its own result
src/reflexes/     the 4 Hz safety layer
src/brain/        the decision loop, the brief shown to the LLM, done-conditions
src/companion/    chat intake, the task queue, standing orders
src/oracle/       the server-side judge
src/harness/      seeded test servers and the plan, brain and chat runners
plans/            skill tests with hand-written steps
brain_tasks/      single requests judged end to end
companion_tasks/  chat scenarios, including the soak tests
```

## Contributing

Contributions are welcome, from bug reports to new skills. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Issues marked `good first issue` are a good place to begin, and the "Known issues" list in [STATUS.md](STATUS.md) has work that is ready to pick up. The project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).

## Related projects

AiCraft borrows ideas from [Mineflayer](https://github.com/PrismarineJS/mineflayer), [mindcraft](https://github.com/kolbytn/mindcraft) and [Voyager](https://github.com/MineDojo/Voyager). It differs from them mainly in judging every result from the server's side and in never using commands to make a task succeed.

## License

[MIT](LICENSE). Minecraft is a trademark of Mojang Studios; this project is not affiliated with Mojang or Microsoft.
