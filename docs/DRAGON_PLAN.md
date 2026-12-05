# From here to the Ender Dragon: the full plan

This file says, step by step, what is left to do on AiCraft and how to do it. It assumes you know nothing about the
project. Read sections 1 to 4 once before you start. After that, work through section 5 in order and use section 6 every
time a run fails.

---

## 1. What the project is and where it stands

**The goal.** AiCraft is a bot built on Mineflayer that plays Minecraft Java 1.21.6 survival on its own. It must go from a
fresh spawn to killing the Ender Dragon, with no items given, no deaths, and every result checked by the server, not by
the bot.

**The proof.** The work is split into 7 stages. Each stage must pass on all three test seeds: **20261109**, **7** and
**42**. A stage starts from the save the previous stage left behind (a *checkpoint*), so a stage can only run on a seed
once the stage before it has passed on that seed.

| Stage | Plan file | Starts from checkpoint | Saves checkpoint | What the bot must do |
|---|---|---|---|---|
| 1 | `scenarios/plans/stage1_iron.json` | fresh world | `stage_iron` | iron tools |
| 2 | `scenarios/plans/stage2_diamond.json` | `stage_iron` | `stage_diamond` | diamonds, iron armour, water bucket |
| 3 | `scenarios/plans/stage3_nether.json` | `stage_diamond` | `stage_nether` | obsidian, flint and steel, light a Nether portal, go in |
| 4 | `scenarios/plans/stage4_fortress.json` | `stage_nether` | `stage_fortress` | find a Nether fortress, kill blazes for 8 blaze rods |
| 5 | `scenarios/plans/stage5_pearls.json` | `stage_fortress` | `stage_pearls` | 12 ender pearls from endermen, back to the overworld |
| 6 | `scenarios/plans/stage6_end.json` | `stage_pearls` | `stage_end` | craft eyes of ender, find the stronghold, fill the End portal, enter the End |
| 7 | **not written yet** | `stage_end` | none | kill the Ender Dragon with gear it made itself |

**Status on 2026-12-06:**

| Stage | 20261109 | 7 | 42 |
|---|---|---|---|
| 1, 2, 3 | passed | passed | passed |
| 4 | not passed (best run: 6 of 8 rods, then died) | not passed (never found a fortress) | passed, but from an old run before the shield and golden helmet were added: **redo it** |
| 5 | cannot run yet | cannot run yet | not passed (reaches the warped forest, dies to endermen or hoglins) |
| 6 | never run | never run | never run |
| 7 | does not exist | does not exist | does not exist |

Checkpoints on disk live in `runtime/checkpoints/<checkpoint name>/<seed>/`. Today these exist: `stage_iron`,
`stage_diamond`, `stage_nether` for all three seeds, `stage_fortress` for seed 42 only, and `end_arrival` (an older,
hand-made one used by the "given kit" dragon tests, not by the ladder).

---

## 2. Tools you need, one time setup

1. **Windows 11** with **Git Bash** and **PowerShell 7** (both are already installed on this machine).
2. **Node.js** 20 or newer. Check: open Git Bash and run `node -v`.
3. **Java 21 or newer** for the Minecraft server. Check: `java -version`.
4. Open Git Bash and go to the project:
   ```bash
   cd /b/minecraft_ai_scratch
   ```
5. Install packages (only needed once, or after `package.json` changes):
   ```bash
   npm install
   ```
6. Check that the code compiles and the tests pass. **Do this before every run and after every code change.**
   ```bash
   npx tsc --noEmit
   npx vitest run
   ```
   `tsc` must print nothing. `vitest` must end with `Tests  N passed` (1029 or more today) and no failures. If either
   fails, fix that first: a run on broken code teaches you nothing.

---

## 3. How a run works

### 3.1 Starting a run

One command runs one stage on one seed. It starts a private Minecraft server, connects the bot, plays the plan, asks the
server to judge the result and, on a pass, saves the checkpoint.

```bash
cd /b/minecraft_ai_scratch
mkdir -p ladder
HARNESS_SERVER_MB=1800 HARNESS_LOCK_WAIT_SEC=10800 npm run plan -- scenarios/plans/stage4_fortress.json --seeds 20261109 --save-checkpoint stage_fortress > ladder/stage4_20261109_01.log 2>&1 &
```

What each part means:

- `HARNESS_SERVER_MB=1800`: memory for the Minecraft server. Keep 1800; less makes the server lag and the bot stall.
- `HARNESS_LOCK_WAIT_SEC=10800`: how long the run may wait in the queue for a free server slot (3 hours).
- `scenarios/plans/stage4_fortress.json`: which stage.
- `--seeds 20261109`: which seed. Use one seed per command so one failure does not hide another.
- `--save-checkpoint stage_fortress`: the checkpoint name to save on a pass. Use the name from the table in section 1.
  **A failed run never saves or overwrites a checkpoint**, so it is always safe to rerun.
- `> ladder/....log 2>&1 &`: write everything to a log file and run in the background. Number the log files (`_01`,
  `_02`, ...) so you keep the history of attempts. The `ladder/` folder is yours; it is not in git.

A stage 4 or 5 run takes 15 to 60 minutes. Stage 6 can take up to 2 hours.

### 3.2 Three runs at once

The machine has **three server slots**. You can start up to three runs; a fourth waits in the queue. See the slots:

```bash
npm run -s harness:lock
```

Each line shows a slot as `held by pid N`, `free`, or `stale (process gone)`. A stale slot is harmless: the next run
reuses it. If a run sits in the queue while a slot shows `free`, it is waiting for free memory: close other programs or
wait.

### 3.3 Reading the result

When the run ends, the log's last lines say `[plan] PASS` or `[plan] FAIL: ...` and give the **run folder**. Show the
short version:

```bash
grep -E "\[plan\] (PASS|FAIL|ERROR)|step [0-9]+ ->|death|run folder" ladder/stage4_20261109_01.log
```

The run folder is `logs/runs/plan_<UTC date>_<time>_<stage>/`. Its files:

| File | What it holds | Use it for |
|---|---|---|
| `verdict.md` | the server's judgement, check by check | why it passed or failed |
| `plan.log` | every step, every reflex, every death, timestamped (UTC) | the story of the run |
| `steps.json` | each step's result and its evidence lines | what a skill tried inside a step |
| `timeline.ndjson` | one snapshot per second: position, health, food, inventory, equipment | how health and position changed before a death |
| `packets.ndjson` | blocks dug and placed, inventory clicks | did the bot dig or place something just before a fall |
| `server.log` | the Minecraft server's own log | server errors, death messages |

### 3.4 Stopping a run

Find the pid with `npm run -s harness:lock`, then in PowerShell:

```powershell
taskkill /PID <pid> /T /F
```

`/T` kills the whole tree (the bot and its server). Stop a run only when it is clearly stuck (see 6.4); otherwise let it
finish, because the end of a run holds the most useful evidence.

### 3.5 Rules for changing code

1. One cause, one fix, one commit. Do not mix fixes.
2. After every change: `npx tsc --noEmit` and `npx vitest run`, both clean.
3. Add a unit test for every pure function you add (examples: `tests/skills/fight_break.test.ts`,
   `tests/skills/chasm.test.ts`, `tests/skills/dig_stairs.test.ts`).
4. Next to each fix, write a code comment that names the seed and what happened, as the existing comments do. The next
   person needs to know why the line exists.
5. Commit and push straight to `main`. Titles are plain English, no `fix:`/`feat:` prefixes (see `AGENTS.md`). Example:
   ```bash
   git add src/reflexes/guard.ts tests/skills/fight_break.test.ts
   git commit -m "Break off a fight with a blaze at 14 health" -m "Seed 20261109 held six rods when ..."
   git push
   ```
6. **Never weaken the test to make it pass.** Do not raise `maxDeaths`, give items, or change what the judge checks. A
   pass must come from the bot.

---

## 4. Where the code is

| Area | File | What it does |
|---|---|---|
| Plan steps | `scenarios/plans/*.json` | the steps of each stage; `onlyIf` and `bestEffort` control when a step runs and whether a failure stops the plan |
| Getting items | `src/skills/obtain.ts` | works out how to get any item (craft, mine, hunt, smelt); the blaze rod and pearl hunts are in `viaHunting` |
| Fighting mobs for drops | `src/skills/hunt.ts` | the hunt loop; `HUNT_MIN_HEALTH = 14` hands back to heal |
| Reflexes | `src/reflexes/guard.ts` | lava escape, drowning, ledge stop, fight, flee, pillar, cornered logic, `fightBreakHealth` |
| Fire and fireballs | `src/reflexes/breath_guard.ts` | putting out fire, ghast shield, punching fireballs back, stepping off rims |
| Walking | `src/skills/world.ts` (`goTo`) | pathfinder settings: Nether floor, no digging over drops, rim cost, no sprint in the Nether |
| Searching | `src/skills/explore_for.ts` | finding a fortress, forest, stronghold; Nether legs tunnel first, chasm check |
| Tunnels and stairs | `src/skills/dig_stairs.ts` | `tunnelToward`, `digStairsUp`; Nether steps crouch |
| Portals | `src/skills/portal.ts` | building, entering, walking back to, relighting, End portal |
| Shelter | `src/skills/shelter.ts` | seal in for the night or to heal; eats while sealed |
| Stronghold | `src/skills/triangulate.ts` | `locate_stronghold`: throws eyes, triangulates, digs down |
| Dragon | `src/skills/fight_dragon.ts` | crystals, bow, melee on the perch |

---

## 5. The plan, in order

Do the steps in this order. Each step says what to run, what "done" means, and where to look when it fails. The
failure playbook in section 6 has the detail for each kind of failure.

### Step 0: start clean

1. `cd /b/minecraft_ai_scratch`
2. `git pull` (in case anything changed).
3. `git status`: must show nothing modified except `aicraft-presentation.html` (ignore that file).
4. `npx tsc --noEmit` and `npx vitest run`: both clean.
5. `npm run -s harness:lock`: all slots free or stale.

**Done when:** all five are true.

### Step 1: pass stage 4 on seed 20261109

**Why first:** it is the closest to passing. The bot finds the fortress at once (it is 20 blocks from the portal) and
usually reaches the blaze spawner and gets 4 to 6 rods before dying.

1. Start the run (command in 3.1, seed `20261109`).
2. Start runs for the other two seeds at the same time (steps 2 and 4 below) so all three slots work.
3. When it ends, read the result (3.3).

**Done when:** `[plan] PASS` and the log says the checkpoint `stage_fortress/20261109` was saved, and
`runtime/checkpoints/stage_fortress/20261109/` exists.

**If it fails:** look at how it died and use the matching section:

| Death message in `plan.log` | Go to |
|---|---|
| `tried to swim in lava`, `fell from a high place`, `doomed to fall` | 6.1 Falls |
| `burned to a crisp`, `went up in flames`, `fireballed by Blaze` | 6.2 Blazes and fire |
| `slain by Wither Skeleton` | 6.3 Melee mobs |
| no death, but `got 0 of 8 blaze_rod` or `too_dangerous` | 6.5 Hunt gives up |
| no death, a step `failed` | 6.6 A step fails without a death |

**If it fails 5 times in a row for different reasons:** the spawner fight is too dangerous as designed. Do the
"safe spawner" change in 6.2.3 before running again.

### Step 2: pass stage 4 on seed 7

**The problem on this seed:** its Nether portal sits on cliffs between chasms that drop straight to the lava sea, and no
run has ever found the fortress. The latest code (not yet tested in a live run) crouches through every tunnel step so it
can bridge chasms without falling, and skips search routes that cross a drop to the lava sea.

1. Run it (seed `7`). Watch the `[explore_for]` lines in the log: `tunnel toward ... arrived`, `left out the leg ...`,
   `unsafe after N steps: ...`.
2. **Done when:** PASS and `runtime/checkpoints/stage_fortress/7/` exists.

**If the bot dies by falling:** see 6.1.

**If the bot survives but the search ends `unreachable` or `not_found_nearby`:** the bot cannot get out of the chasms on
foot. Then do the **new portal** fix, in this order, trying each before the next:

1. **Search further and in a straight line.** In `scenarios/plans/stage4_fortress.json`, step `explore_for` already has
   `"maxDistance": 1024`. Add `"direction"` (one of `north`, `south`, `east`, `west`) and run once per direction. If one
   direction finds the fortress, keep it for seed 7 in a copy of the plan (`stage4_fortress_seed7.json`) only if no
   general fix works; a per-seed plan is a last resort and must be noted in `docs/PLAN.md`.
2. **Leave from a different spot.** The bot already goes back to the overworld for food. Add a step that, in the
   overworld, walks 200 to 300 blocks away, mines obsidian again (the stage 3 skill `obtain obsidian` does this with a
   water bucket on lava), builds a second portal (`portal {action: "build_nether"}`) and enters it. A new overworld spot
   gives a new Nether spot 8 times closer to the origin. Write this as plan steps with `onlyIf` so they run only after the
   search failed. This needs 10 obsidian and a flint and steel; the bot has both skills.
3. **Find the fortress from the overworld side.** Fortresses are generated along a grid in the Nether; there is no
   honest way for the bot to know where without looking. Do not use `/locate`: the judge would rightly count it as
   cheating.

### Step 3: redo stage 4 on seed 42

The saved `stage_fortress/42` was made before the bot fetched a shield and golden helmet, so stage 5 on seed 42 starts
without them. Run stage 4 on seed 42 again so its checkpoint matches the current plan.

**Done when:** PASS. The old checkpoint is replaced. **If it fails:** keep the old checkpoint (a failed run never
overwrites it) and use section 6; stage 5 can still run from the old one meanwhile.

### Step 4: pass stage 5 (ender pearls) on seed 42

The plan: shelter if night, go to the overworld for food, a shield and a golden helmet, rest, go back, walk to the
nearest warped forest (endermen gather there, nothing else hostile), kill endermen for 12 pearls, go back through the
portal.

1. Run `scenarios/plans/stage5_pearls.json`, seed `42`, `--save-checkpoint stage_pearls`.
2. **Done when:** PASS and `runtime/checkpoints/stage_pearls/42/` exists.

**What usually goes wrong and what to do:**

| What happens | Do this |
|---|---|
| Dies to endermen (`slain by Enderman`) | 6.7 Endermen |
| Dies to a hoglin on the way (crimson forest) | 6.3 Melee mobs (hoglins) |
| `No nether_portal within 48 blocks` | 6.8 Portal problems |
| Dies in the overworld while getting food (creeper, skeleton, zombie at night) | 6.9 Overworld trip |
| Falls into lava on the way to the forest | 6.1 Falls |

### Step 5: pass stage 5 on seeds 20261109 and 7

Only after step 1 and step 2 have saved `stage_fortress` for those seeds. Same command and same playbook as step 4.
Seed 20261109's warped forest is about 90 blocks from its portal.

### Step 6: first run of stage 6 (eyes, stronghold, End portal)

The plan exists (`scenarios/plans/stage6_end.json`) but has never run. Steps: shelter if night, craft 12 eyes of ender
(blaze powder from rods + pearls), food, rest, `locate_stronghold` (throws eyes and triangulates), `explore_for
stronghold` (digs down at the estimate), `portal activate_end` (walks or tunnels up to 160 blocks to the portal room and
fills the frames), `portal enter_end`.

1. Run it on the first seed that has a `stage_pearls` checkpoint:
   ```bash
   HARNESS_SERVER_MB=1800 HARNESS_LOCK_WAIT_SEC=10800 npm run plan -- scenarios/plans/stage6_end.json --seeds 42 --save-checkpoint stage_end > ladder/stage6_42_01.log 2>&1 &
   ```
2. **Done when:** PASS (the judge checks the bot is in the End and has the `story/enter_the_end` advancement) and
   `runtime/checkpoints/stage_end/<seed>/` exists.
3. Then the other two seeds.

**Likely failures and fixes:** see 6.10 Stronghold and End portal. The biggest risk is **too few eyes**: 12 pearls make
12 eyes, the frame needs up to 12 (some frames come pre-filled), and every throw has a 1 in 5 chance to break the eye.
If a run ends with `Ran out of ender_eye after filling N frame(s)`, raise stage 5's pearl count from 12 to 16 (in
`stage5_pearls.json`, both the `obtain` count and the `expect` lines) and rerun stage 5 on that seed before stage 6.

### Step 7: write stage 7 (the dragon) and pass it

There is no stage 7 file yet. The dragon skill exists and has killed the dragon in a test where the gear was **given**
(`scenarios/plans/beat_game_from_end.json`: Protection IV diamond armour, Feather Falling IV boots, Power V bows, 320
arrows). Stage 7 must do it with gear the bot earned.

#### 7.1 Decide the gear and where it is earned

What the dragon fight needs, in order of importance, and where the bot gets each:

| Need | Why | Earn it in |
|---|---|---|
| A bow and at least 64 arrows | the dragon flies; crystals on tall pillars need shooting | overworld, before stage 6 ends: string from spiders, sticks, flint from gravel, feathers from chickens |
| Diamond or full iron armour | the dragon's hits and its breath | already have iron from stage 2; diamond armour needs 24 diamonds |
| Feather Falling boots | the dragon throws the bot 40 to 70 blocks | an enchanting table (4 obsidian, 2 diamonds, a book) plus levels from mining and smelting |
| Blocks (64+ cobblestone) | pillar to crystals, bridge out to the island | mine on the way |
| Food (16+) and a water bucket | healing; water breaks a fall in the End | already have both |

The simplest version that has a real chance: **bow + 128 arrows, full iron armour, a shield, 64 cobblestone, 16 food,
water bucket.** Enchanting is the hardest part; leave it for the second attempt.

#### 7.2 Write the gear step

Make `scenarios/plans/stage6b_gear.json` that starts from `stage_pearls` (overworld, by the portal) and saves
`stage_pearls_geared`, with steps:

1. `shelter` until morning if night.
2. `obtain` `bow` 1 (the bot will plan string, sticks, crafting).
3. `obtain` `arrow` 128 (flint, sticks, feathers).
4. `obtain` `cobblestone` 64.
5. `obtain` `food` 16.

Then change stage 6 to start from `stage_pearls_geared` instead of `stage_pearls`. Copy the `expect` block style from
`stage5_pearls.json`: inventory `bow >= 1`, `arrow >= 128`, `maxDeaths: 0`.

If `obtain bow` fails because spiders are scarce: the hunt's spider route is `hunt {item: "string"}`; spiders spawn at
night in the dark. Add a night wait the way `viaHunting` waits for endermen in the overworld (see "wait for dusk" in
`src/skills/obtain.ts`).

#### 7.3 Write stage 7

Make `scenarios/plans/stage7_dragon.json`, copied from `beat_game_from_end.json` but:

- `"checkpoint": "stage_end/{seed}"`
- **remove the whole `setup` list** (nothing given)
- keep `"plan"`: one step `fight_dragon {timeoutSec: 1800}`
- keep `"expect"`: `killed:ender_dragon >= 1`, advancement `end/kill_dragon`, `maxDeaths: 0`.
- `"timeoutSec": 2400`

#### 7.4 Run it and read the dragon logs

```bash
HARNESS_SERVER_MB=1800 HARNESS_LOCK_WAIT_SEC=10800 npm run plan -- scenarios/plans/stage7_dragon.json --seeds 42 > ladder/stage7_42_01.log 2>&1 &
```

See 6.11 for what to do when it fails. **Done when:** PASS on all three seeds.

### Step 8: the full matrix

When every stage has passed on every seed, run the whole ladder again from scratch to prove it repeats. Look at
`scripts/run_matrix.ts` (`npm run matrix -- --help`) and the audit2-f row in `docs/PLAN.md`. Run stage 1 to 7 on each seed
in order, saving checkpoints as you go. **Done when:** 21 passes (7 stages × 3 seeds), each judged by the server.

If one stage fails in the matrix after it passed before, it is flaky: run that stage 5 times on that seed. Fewer than
4 of 5 passes means it needs another fix (section 6); do not move on.

### Step 9: independent audit

Ask a reviewer (a person, or a fresh Claude session given only the project folder and the goal in section 1) to check the
claim from the code and the run folders, not from commit titles: are any items given, any judge checks loosened, any
deaths allowed? Fix anything they find and rerun the affected stages.

### Step 10: write it up

Update `README.md`: what the bot does, how to run each stage (the commands above), the final table of passes with run
folder names, and the known limits. Update `docs/PLAN.md` (the audit2-e and audit2-f rows) with the passes.

---

## 6. Failure playbook

Use this every time a run fails. Always do **6.0** first.

### 6.0 First look at any failure (5 minutes)

1. The short result:
   ```bash
   grep -E "\[plan\] (PASS|FAIL|ERROR)|step [0-9]+ ->|death|run folder" ladder/<your log>.log
   ```
   Note: the failing **step number**, its **message**, and the **death cause** if any.
2. Go to the run folder it names: `cd logs/runs/<run folder>`.
3. The last 40 meaningful log lines (reflex take-over/release noise removed):
   ```bash
   grep -vE "(took over|released)$" plan.log | tail -40
   ```
4. Health and position, one line per second, for the last 30 seconds:
   ```bash
   grep snapshot timeline.ndjson | tail -30 | sed -E 's/.*"at":"[^T]*T([^Z.]*)[^"]*".*"pos":\[([0-9.-]+),([0-9.-]+),([0-9.-]+)\].*"health":([0-9.]+).*/\1 \2 \3 \4 h\5/'
   ```
   Read it like this:
   - **y drops by 20+ in one or two seconds**: a fall. Section 6.1.
   - **health drops about 1 per second while the bot stands still**: burning or magma. Section 6.2.
   - **health drops 3 to 7 at a time**: something is hitting it. Find what in `plan.log` (`fight:` lines name the mob).
   - **position does not change for a long time**: stuck. Section 6.4.
5. What it held and wore at the end:
   ```bash
   grep snapshot timeline.ndjson | tail -2 | head -1 | grep -oE '"(items|equipment)":\{[^}]*\}'
   ```
   Check: is a weapon in `mainhand`? A shield in `offhand`? Any building blocks (`netherrack`, `cobblestone`,
   `soul_soil`...)? Enough food?
6. What the step tried (evidence lines):
   ```bash
   python -c "import json;d=json.load(open('steps.json',encoding='utf8'));[print(e) for e in d['steps'][-1]['result'].get('evidence',[])]"
   ```
7. Dig and place actions just before the end (did the bot dig its own floor? place a bridge?):
   ```bash
   grep -E "block_dig|block_place" packets.ndjson | tail -15
   ```
8. Write down in one sentence: **what the bot was doing, what killed it or stopped it, and which code made that
   decision.** If you cannot write that sentence, you have not found the cause yet: keep reading the logs. Do not guess
   a fix.

### 6.1 Falls (into lava, from a height)

**How to recognise:** death cause `tried to swim in lava`, `fell from a high place`, `doomed to fall`; y drops 20+ in a
second; usually in the Nether, where the lava sea's top is at y 31.

**Find which kind of fall it is** (look at the 3 seconds before the y drop):

| What the logs show just before | Kind | Where to fix |
|---|---|---|
| `block_dig` of a block at y = bot y − 1 | the bot dug its own floor | `world.ts`: `exclusionAreasBreak` (`overDrop`, below-feet rule) |
| `fight:` or `flee:` took over, then the drop | a fight or flee walked off an edge | `guard.ts`: `fight()` (`dropAhead` check), `moveAwayFrom` (`safeAwayDir`) |
| health drops a few points, then the drop | knockback from a hit or a fireball | `breath_guard.ts`: `stepOffRim`, `rangedNear`, `KNOCKERS` list; ghast shield |
| `[explore_for] walk to ... failed ... trying again` | a pathfinder walk | `explore_for.ts` (`walkXZ`) and `world.ts` (`goTo` costs) |
| `tunnel toward ...` and `block_place` lines | a tunnel or bridge step | `dig_stairs.ts` (`tunnelToward`; crouch, "never past the middle") |
| none of the above, the bot was jumping (y going up and down by 1) | jumped off while walking | `guard.ts` ledge stop (`ledge` on `physicsTick`) |

**General rules that already exist** (check they ran; if the log shows they did not, that is the bug):

- The Nether ledge stop runs every physics tick and cancels forward movement 0.8 blocks before a drop of more than 4.
  It stands aside during tunnel steps (`suspendLedgeStop`).
- Nether walks never go below y 34, never dig a block with two open blocks under it, never bridge, never sprint, and pay
  extra to step beside a drop of 5 or more.
- Nether tunnel steps crouch (a crouching player cannot walk off an edge).

**If a new kind of fall appears:** add the smallest rule that would have stopped *that* fall, with a unit test on a
fake world (copy the style of `tests/skills/nether_over_drop.test.ts`), and a comment naming the seed.

**If the same place keeps killing the bot on one seed** (seed 7 died at one hole ten times): stop fixing reflexes and
change the route so the bot never goes there (chasm check, tunnel-first legs, or the new-portal fix in step 2).

### 6.2 Blazes, fire and magma

**How to recognise:** `burned to a crisp`, `went up in flames`, `fireballed by Blaze`, `discovered the floor was lava`
(that one is magma); health dropping about 1 per second.

#### 6.2.1 Check the hand-back worked

At the spawner, the hunt must hand back below 14 health (`HUNT_MIN_HEALTH` in `hunt.ts`), and a fight with a blaze must
break off at 14 (`fightBreakHealth` in `guard.ts`). After that, `obtain.ts` falls back 20 blocks, shelters 1.5 minutes,
rests to 18 and goes back. In `plan.log` you should see these lines in order:

```
[obtain] fell back 20 blocks from the spawner to heal: ...
[obtain] sheltered by the spawner to heal: done
[obtain] back toward the spawner: ...
```

- **If health went below 14 and those lines did not follow within a few seconds:** something held the bot. Look for
  what was running: a `fight:` take-over that kept repeating (the fight reflex re-engaging every 250 ms), a hunt waiting
  on a reflex, a `goTo` that did not return. Fix the code path so the health check runs first.
- **If the shelter line says `failed`:** see 6.6 (shelter failures), usually no blocks or a mob next to the bot.
- **If the bot died while sheltering or resting:** it was still burning. Fire lasts about 8 seconds and cannot be put
  out in the Nether. Raise the hand-back level (14 to 16) in both places together, and add a unit test.

#### 6.2.2 Standing in fire or on magma

- Fire in the bot's own block is punched out by `breath_guard.ts` (`punchOut`). Look for `standing in fire: punching it
  out`.
- Magma: tunnels refuse a magma floor (`tunnelStep`), and the guard crouches off magma (`magma underfoot: crouching off
  it`). If the bot stood on magma without that line, check the block under it in `timeline.ndjson` position and why the
  reflex did not fire.

#### 6.2.3 The "safe spawner" change (if blaze deaths keep coming)

The robust way players farm blazes: stand in a 1-wide, 2-high slot with a ceiling, next to the spawner, so blazes can
only come at the bot from one side and fireballs hit the walls. Build it like this, as a new function in `obtain.ts`
called before the rounds start:

1. Walk to a cell 2 to 3 blocks from the spawner on the same level (the existing "back toward the spawner" code).
2. Place blocks on the cell's two side walls at feet and head height and one block above the head (use
   `shelter.ts`'s placing helpers or `placeSkill`). Leave the side facing the spawner open.
3. Hunt from that cell with `hunt {item: blaze_rod}`; blazes that come close are hit through the opening.
4. Heal inside the same cell by closing the opening with one block (shelter), then reopen it.

Add a unit test for the cell-choosing function (a fake world, like `tests/skills/shelter_blueprint.test.ts`).

### 6.3 Melee mobs (wither skeletons, hoglins, brutes, creepers)

**How to recognise:** `slain by Wither Skeleton`, `slain by Hoglin`, `blown up by Creeper`; health drops 3 to 7 at a
time; `fight:` and `flee:` lines.

The existing rules (in `guard.ts`):

- `HARD_HITTERS` (hoglin, zoglin, piglin brute, wither skeleton): the fight breaks off at 12 health and the bot gets
  away (flees, or pillars 3 blocks up from hoglins).
- If a flee moves less than 1.5 blocks in any 1.5 seconds, the bot is **cornered** for 15 seconds and fights on to 6.
- Two or more hostiles at arm's length: break at 10.
- Shield up between swings against hard hitters and endermen.
- Creepers: run until 10 blocks off when hurt; if cornered and the creeper is within 4, hit it back.

**What to check:**

1. Did the bot have its sword in hand (`mainhand` in the snapshot)? If it held a block, see why: the hunt or a walk was
   placing blocks. Make sure `bestWeaponInHand` runs before each strike.
2. Did it start the fight already hurt? Look at health when the `fight: took over` line appears. If below 16, the step
   before it should have healed: add a `healIfLow` or `rest` before that step.
3. Did the flee get stuck (`flee: took over / released` repeating with no position change)? The cornered rule should
   switch to fighting; if it did not, check `moveAwayFrom`'s return value is used.
4. Wither skeletons also give the **wither** effect (health keeps dropping after the hit). Treat a wither-skeleton fight
   as a 14-health break like blazes if 12 is not enough.

### 6.4 The run is stuck (no death, no progress)

**How to recognise:** the half-hourly check or you see no new `plan.log` line for 15+ minutes, or the same line
repeating (`walk ... failed (stuck)`, `tunnel ... unsafe after 70 steps: ...` every 20 seconds), or the position in
`timeline.ndjson` going back and forth.

1. Note the repeating line and the position.
2. Stop the run (3.4).
3. Find the loop in the code: a `for` loop that calls the same skill again when the skill "did something" but got no
   nearer. Every such loop needs a **no-headway exit**: compare the distance to the goal before and after, and stop if
   it did not shrink by at least a few blocks (see the `flat - 4` check in `explore_for.ts`).
4. If the bot ran out of something (blocks, food, arrows), make the step fetch it first, or let it use another item
   (bridge blocks now include soul soil, basalt, blackstone and stones).

### 6.5 The hunt gives up without a death

**Messages:** `got 0 of 8 blaze_rod`, `Hunting for blaze_rod failed: ...`, `no more blaze within 48 blocks`,
`could not get back within 16 blocks of the spawner`.

1. `too_dangerous`: the bot stopped at 14 health and the caller did not heal and retry. Check the round loop in
   `viaHunting` (it allows 10 rounds) and why it stopped early.
2. `not_found_nearby` with the spawner far away: the bot could not reach the spawner. Look at the evidence lines `walk to
   the spawner, try N` and `tunnelled toward the spawner`. Fix the route (pillar, tunnel) rather than waiting far away.
3. Kills but no rods: a rod drops about half the time. More rounds, not a code change.

### 6.6 A step fails without a death

1. Read the step's message and its evidence (6.0, item 6). The message names a **cause** (`missing_item`,
   `not_found_nearby`, `inventory_full`, `blocked`, `no_progress`, `unreachable`).
2. `inventory_full`: the bag had no room. `junk.ts` drops junk (`JUNK_KEEP`) and redundant gear (`redundantGear`) when
   full. Add the useless item it carried to `JUNK_KEEP` with a keep count of 0.
3. `missing_item`: a step needed an item the plan did not fetch first. Add an `obtain` step before it, or make the skill
   fetch it.
4. Shelter `failed`: usually no blocks to build with, or a mob next to the bot. The callers fetch netherrack first in the
   Nether; check the evidence for which.
5. Portal: see 6.8.

### 6.7 Endermen (stage 5)

Endermen have 40 health, hit for about 4 through iron armour, and teleport, so running away does not work. Today's
rules: rest to 18 before each round, prefer an enderman with no other enderman within 8 blocks, shield up between
swings, no bridging during the chase.

If deaths continue, in this order:

1. **Make sure it has a sword in hand and a shield on the arm** for the whole fight (snapshot `equipment`).
2. **Fight from under a 2-high ceiling.** Endermen are 3 blocks tall and cannot walk into a space 2 high. Dig a
   1-wide, 2-high pocket into a wall (use `tunnelToward` for 2 steps), stand inside it facing out, and only hit endermen
   that come to the opening. Add this as "pick a spot" before each round in the pearl loop in `obtain.ts`.
3. **Water.** Endermen take damage from water and avoid it, but water evaporates in the Nether, so this only works in
   the overworld at night.
4. **More armour.** If the bot reached stage 5 with diamonds to spare, `obtain diamond_chestplate` before the trip cuts
   the damage.

### 6.8 Portal problems

| Message | Cause | Fix |
|---|---|---|
| `No nether_portal within 48 blocks` | the bot wandered off (food or gold trip) and could not walk back | `portal.ts` walks back to where it came out (`cameOutAt`) in 24-block legs and tunnels; read the `walked back` evidence lines for why each failed |
| `the portal was gone ... relit` / `did not bring it back` | a creeper or ghast blew up the portal | relighting needs flint and steel and the frame intact; if the frame is broken, add a rebuild step (`portal build_nether` needs 10 obsidian) |
| `Stood at nether_portal, but dimension stayed` | the bot was beside the portal, not in it | the skill walks into a bottom portal block by hand; check `walked into the portal by hand (still outside)` |

### 6.9 The overworld trip (food, shield, helmet) in stages 4 and 5

1. **Night:** the plan shelters on the Nether side if night, then the overworld trip shelters again if night falls
   (`night fell while gathering food`). The shelter now eats while sealed in so the bot heals.
2. **Too few animals** (`Could only make 2 of 8 cooked meat`): the trip is best effort. The pearl hunt then relies on
   mushroom stew in the Nether. If the bot starves in a later step, add a second food source: `obtain bread` (wheat from
   villages or grass seeds) or fish (`fish` skill with a rod: sticks + string).
3. **Gold for the helmet led it deep underground** and it could not walk back: see the portal row above.

### 6.10 Stronghold and End portal (stage 6)

| Message | What to do |
|---|---|
| `Need at least 2 ender_eye to triangulate` | crafting failed: check the `obtain ender_eye` step (blaze powder, crafting table) |
| `The two eye flights did not cross ahead` | the sideways walk was too short or blocked; raise `baseline` in the plan step (`locate_stronghold {baseline: 300}`) |
| `explore_for` stronghold `no stronghold block seen under the estimate` | the estimate is off; the skill digs at the estimate and 4 spots 16 blocks around; widen `DIG_SPOTS` in `explore_for.ts` or add a third throw |
| `No end_portal_frame within 160 blocks` | the bot found a stronghold corridor but the portal room is further; walk the stronghold's corridors toward unexplored brick, or throw one more eye from inside (eyes point to the stronghold's start, not the portal room) |
| `Ran out of ender_eye after filling N frame(s)` | too few eyes: raise the pearl count in stage 5 (step 6 above) |
| Death by silverfish in the stronghold | add `silverfish` to the fight rules; break the spawner in the portal room (`src/dimensions/stronghold/portal_activator.ts` already has a helper) |
| Death in the portal room's lava | the lava pool is under the portal; `portal activate_end` walks onto the frames; make it fill frames from outside the ring |

### 6.11 The dragon (stage 7)

Read `src/skills/fight_dragon.ts` first; it has its own evidence lines. Failures and fixes:

| What happens | Do this |
|---|---|
| Thrown off the island by the dragon's wing, dies from the fall | water bucket clutch (`fall_guard.ts`) must fire; check `fall:` lines. Without Feather Falling, stay near the centre fountain where the floor is wide, and keep away from the dragon when it flies low (`swoopingDragon`) |
| Dies in the dragon's breath (purple cloud) | `breath_guard.ts` steps out of breath clouds; check `breath:` lines |
| Out of arrows before the crystals are gone | earn more arrows in the gear step (7.2); shoot crystals from closer; pillar up next to a pillar and hit the crystal with the sword |
| Crystals in iron cages (the two tallest pillars) | pillar up beside the pillar and break the cage bars, then hit the crystal; never stand next to a crystal when it explodes |
| Endermen on the island | wear a carved pumpkin (no eye contact aggro), or fight under a 2-high ceiling (6.7) |
| Time runs out with the dragon alive | melee the dragon when it perches on the fountain (`perched`), that is where most damage comes from |

---

## 7. A day of work, as a checklist

1. Step 0 (start clean).
2. Start up to three runs, one per seed, for the lowest stage not yet passed on that seed.
3. While they run: read the last finished failure with 6.0, write the one-sentence cause, fix it (3.5), test, commit,
   push.
4. Every 30 minutes: `npm run -s harness:lock` and `tail -3` each running log. Stop a run that is stuck (6.4) and fix the
   loop.
5. When a run finishes: PASS means move that seed to the next stage; FAIL means back to item 3.
6. At the end of the day, write in `docs/PLAN.md` which stage each seed has passed and which run folder proves it.
