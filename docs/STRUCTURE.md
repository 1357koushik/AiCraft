# Repository Structure & Module Guide

Single reference describing what every folder and subsystem in AiCraft does, separating the active **v2 architecture** (LLM decision loop + skill contract + server oracle) from legacy v1 modules and runtime directories.

---

## 1. Top-Level Layout

| Path | Role |
| --- | --- |
| `src/` | Bot runtime, skills, safety reflexes, LLM brain, companion chat loop, oracle judge, and harness runners |
| `scenarios/` | All server-judged test specs (`plans/`, `brain/`, `companion/`, `legacy/`) |
| `scripts/` | CLI entrypoints for running bots, test suites, regression matrices, data exports, and registry coverage |
| `tests/` | Vitest unit & contract suites grouped by area (`skills/`, `brain/`, `harness/`, `legacy/`, `helpers/`) |
| `docs/` | Project documentation, architecture guide, roadmap, live verification status, charter, and protocol audits |
| `config/` | Runtime configuration (`config.yaml` — server host/port, LLM provider/model, owner names) |
| `data/` | Exported Minecraft 1.21.6 vanilla registries/recipes/loot tables (`vanilla/`), capability mappings (`coverage/`), and saved build checkpoints (`builds/`) |
| `server-kit/` | Datapack (`datapacks/bot_oracle/`) and `server.properties` templates used by the test harness |
| `.github/` | Issue and pull-request templates |
| `README.md`, `AGENTS.md` | Project quickstart, engineering invariants, and contributor policies at repo root |

### Local / Gitignored Directories (never committed)

| Path | Role |
| --- | --- |
| `server/` | User-supplied vanilla Minecraft 1.21.6 `server.jar` and `eula.txt` for live runs |
| `runtime/` | Ephemeral harness server instance, seeded test worlds, and generated RCON secrets per run |
| `logs/` | Per-run verification output (`logs/runs/<runId>/`: `verdict.md`, `verdict.json`, `timeline.ndjson`, `decisions.ndjson`, server log, packet traces) |
| `references/` | External reference clones (`mc-planner`, `mindcraft`, `voyager`) |
| `dist/`, `node_modules/` | TypeScript build artifacts and npm dependencies |

---

## 2. `scenarios/` — Judged Task & Plan Specs

| Subfolder | Runner | What it contains |
| --- | --- | --- |
| `scenarios/plans/` | `npm run plan -- <file>` | Hand-written skill step plans with no LLM involved (`stone_pickaxe.json`, `fuel_furnace.json`, `phase6_*`, `phase7_*`, `phase8_*`, etc.). Proves body skills alone against server checks. |
| `scenarios/brain/` | `npm run brain -- <file>` | Single natural-language requests run through the LLM decision loop and judged end-to-end (`guard_night.json`, `build_golems.json`, `death_recovery.json`, etc.). |
| `scenarios/companion/` | `npm run companion:test -- <file>` | Multi-turn owner chat scenarios, standing orders, idle hunger/death recovery, and long soak specs (`soak_2h.json`). |
| `scenarios/legacy/` | `npm run task -- <file>` | Legacy v1 specs (`stone_pickaxe.json`, `wooden_pickaxe.json`) kept for compatibility with `run_task.ts`. |

> All four CLI scripts accept canonical `scenarios/...` paths and also resolve legacy shorthand paths (`plans/...`, `brain_tasks/...`, `companion_tasks/...`, `tasks/...`).

---

## 3. `docs/` — Documentation

| File | Purpose |
| --- | --- |
| `docs/STRUCTURE.md` | This directory and module reference ("what does what"). |
| `docs/STATUS.md` | Live server-judged pass rates, fixed protocol/skill bugs, and open known issues. |
| `docs/ROADMAP.md` | End-to-end Phase 0–9 architecture spec, testing matrix, and phase completion gates. |
| `docs/CAPABILITIES.md` | Exhaustive numbered catalogue of vanilla survival actions mapped by `scripts/check_coverage.ts`. |
| `docs/CHARTER.md` | Core engineering principles (LLM plans, deterministic skills act, server oracle judges). |
| `docs/ACTION_AUDIT.md` | Mineflayer 4.39.0 / Minecraft Java 1.21.6 window offsets, packet bugs, and verified workarounds. |

---

## 4. `src/` — Source Code

### Active v2 Architecture

| Folder | What it does |
| --- | --- |
| `src/skills/` | All 35 registered contract skills (`registry.ts`, `contract.ts`, movement `go_to.ts`/`boat.ts`/`explore_for.ts`, gathering `mine.ts`/`chop_tree.ts`/`obtain.ts`/`descend.ts`, building `build.ts`/`clear.ts`/`place.ts`/`farm.ts`, storage `store.ts`/`take.ts`/`sort_storage.ts`/`inspect_container.ts`/`container_io.ts`, workstations `use_station.ts`/`windows.ts`/`use_block.ts`, combat/survival `guard.ts`/`hunt.ts`/`sleep.ts`/`shelter.ts`/`eat.ts`/`equip.ts`/`recover_items.ts`/`fish.ts`/`interact_entity.ts`, and dimensions `portal.ts`/`barter.ts`/`triangulate.ts`/`fight_dragon.ts`). |
| `src/brain/` | Event-driven LLM planner: brief serialization (`brief.ts`), Zod schema validation & task notes (`decision.ts`), skill-loop orchestration (`loop.ts`), done-condition handovers (`handovers.ts`), crafting missing-item planner (`requirements.ts`), and LLM call budget/retry logic (`llm_client.ts`). |
| `src/companion/` | Long-lived chat daemon (`main.ts`, `companion.ts`): owner chat intake, instant code control commands (`stop`, `pause`, `status`, `orders`), queued tasks, standing orders, automatic food/death errands, and reconnect recovery. |
| `src/reflexes/` | 4 Hz safety preemption layer (`body.ts` lock/pause wrapper, `guard.ts` creeper flee / mob fight / food / lava / drowning reflexes, `combat.ts` shared LOS/crit/sprint-reset/bow helpers, `armor.ts` automatic best-armor equipping). |
| `src/building/` | Parametric layered structure compiler, golem blueprints, bill-of-materials calculator, resumable `BuildProgress` checkpoints (`design.ts`), plus the 6-entry automation library, schematic JSON loader, site survey, and yield evaluator (`library.ts`). |
| `src/oracle/` | Server-side ground-truth verifier: RCON protocol client (`rcon.ts`), SNBT parser (`snbt.ts`), world/entity/block/region probes (`probe.ts`), expectation matcher (`expect.ts`), stats/advancements readers (`files.ts`), log parser (`log.ts`), offline UUID helper (`uuid.ts`), and run verdict assembler (`session.ts`). |
| `src/harness/` | Fresh-world test runners & regression tooling: vanilla server lifecycle (`server.ts`), base judged session (`judged_run.ts`), second-player owner simulator (`owner_sim.ts`), step-plan runner (`plan_runner.ts`), brain runner (`brain_runner.ts`), companion chat runner (`companion_runner.ts`), batch reporter (`batch.ts`), and Phase 9 regression matrix classifier (`matrix.ts`). |
| `src/connection/` | Bot socket creation and Minecraft 1.21.6 protocol fixes (`index.ts`, `protocol_fixes.ts` for sprinting/waking/elytra ids and enchanted-tool digging). |
| `src/knowledge/` | Authoritative game knowledge loaded from `data/vanilla/1.21.6/` (`vanilla.ts`) and harvest/tool tier tables (`harvest.ts`). |
| `src/memory/` | Per-server persistent places memory (`places.ts`), skill/world store (`index.ts`), and cached plan lookups (`plan_cache.ts`). |
| `src/llm/` | Provider adapters (`openai_compatible.ts`, `anthropic.ts`, `mock.ts`), client factory (`index.ts`), and structured response parser (`parser.ts`). |
| `src/perception/` | Read-only bot snapshot builders (`blocks.ts`, `entities.ts`, `inventory.ts`, `vitals.ts`, `world_state.ts`). |
| `src/config/`, `src/safety/`, `src/types/`, `src/utils/` | Config/env loader, survival invariants/allowlists, shared TS types, structured Pino logger, vector/math helpers, runtime `dataDir`/`logDir` path helpers (`paths.ts`), and packet tracing (`packet_trace.ts`). |

### Legacy v1 / Shared Transitional Modules

| Path | Status & Notes |
| --- | --- |
| `src/main.ts`, `src/agent/` | Older once-a-second tick-loop agent (`arbiter.ts`, `goals.ts`, `loop.ts`, DAG planner). Invoked only by legacy `npm start` and `npm run task`. |
| `src/actions/` | Legacy action library (`combat/`, `exploration/`, `mining/`, `movement.ts`, etc.). **Note:** `src/actions/reliable_craft.ts` (settled window clicking, `dropReliably`, `withInventoryLock`) and `src/actions/world_interaction.ts` are still actively imported by `src/skills/` and `src/reflexes/`. |
| `src/dimensions/` | Early unverified v1 dimension/boss stubs kept for legacy tests only; active dimension skills live in `src/skills/portal.ts`, `barter.ts`, `triangulate.ts`, and `fight_dragon.ts`. |
| `src/prompt/`, `src/survival/`, `src/ui/` | Legacy v1 prompt templates, death tracker, and console dashboard helpers. |

---

## 5. `tests/` — Automated Vitest Suites

| Folder | Scope |
| --- | --- |
| `tests/skills/` | Unit & contract tests for active skills, building designs, library farms, workstation layouts, LOS combat, guard hardening, and dragon/dimension helpers. |
| `tests/brain/` | Decision parsing, task notes, requirements/crafting math, handovers, companion standing orders, memory, places, safety, config, and vanilla knowledge. |
| `tests/harness/` | Server oracle RCON/SNBT/log parsing, coverage audit (`coverage.test.ts`), batch summaries, regression matrix classifier, and mocked scenario loops. |
| `tests/legacy/` | Regression tests covering older v1 `agent/`, `actions/`, and `dimensions/` modules. |
| `tests/helpers/` | Shared temp-output path isolation helpers (`test_paths.ts`). |

---

## 6. `scripts/` — CLI Entrypoints & Tooling

| Script | npm Command | Purpose |
| --- | --- | --- |
| `scripts/run_plan.ts` | `npm run plan` | Run a body-only step plan across seeds |
| `scripts/run_brain.ts` | `npm run brain` | Run one natural-language task through the LLM decision loop |
| `scripts/run_companion.ts` | `npm run companion:test` | Run a scripted owner chat scenario against the companion daemon |
| `scripts/run_matrix.ts` | `npm run matrix` | Run `quick` / `phase6-8` / `full` / `plans` / `brain` matrices with `Body`/`Brief`/`Brain`/`Harness` failure classification and false-success detection |
| `scripts/run_brain_suite.sh` | — | Shell loop running all `scenarios/brain/*.json` specs (except `stone_pickaxe`) |
| `scripts/check_coverage.ts` | `npm run coverage` | Verifies every 1.21.6 custom stat, trigger, block, menu, and entity maps to `docs/CAPABILITIES.md` |
| `scripts/export_game_data.ts` | `npm run export:data` | Regenerates `data/vanilla/<version>/` directly from `server/server.jar` |
| `scripts/run_task.ts`, `inspect_world.ts`, `repro_craft.ts`, `test_live_auto.ts` | `npm run task`, `inspect:world`, `live:connect` | Legacy v1 runner and live diagnostics utilities |
