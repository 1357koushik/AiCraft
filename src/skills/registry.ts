import type { SkillDefinition, SkillRegistry } from './contract.js';
import { craftSkill } from './craft.js';
import { useBlockSkill } from './use_block.js';
import { inspectContainerSkill } from './inspect_container.js';
import { obtainSkill } from './obtain.js';
import { chopTreeSkill } from './chop_tree.js';
import { collectDropsSkill } from './collect_drops.js';
import { mineSkill } from './mine.js';
import { goToSkill } from './go_to.js';
import { placeSkill } from './place.js';
import { equipSkill } from './equip.js';
import { eatSkill } from './eat.js';
import { restSkill } from './rest.js';
import { storeSkill } from './store.js';
import { takeSkill } from './take.js';
import { useStationSkill } from './use_station.js';
import { comeToSkill } from './come_to.js';
import { followSkill } from './follow.js';
import { giveSkill } from './give.js';
import { guardSkill } from './guard.js';
import { huntSkill } from './hunt.js';
import { exploreForSkill } from './explore_for.js';
import { rememberPlaceSkill } from './remember_place.js';
import { sleepSkill } from './sleep.js';
import { shelterSkill } from './shelter.js';
import { descendSkill } from './descend.js';
import { recoverItemsSkill } from './recover_items.js';
import { clearSkill } from './clear.js';
import { buildSkill } from './build.js';
import { farmSkill } from './farm.js';
import { sortStorageSkill } from './sort_storage.js';
import { interactEntitySkill } from './interact_entity.js';
import { fishSkill } from './fish.js';
import { portalSkill } from './portal.js';
import { barterSkill } from './barter.js';
import { locateStrongholdSkill } from './triangulate.js';
import { fightDragonSkill } from './fight_dragon.js';

/**
 * The skill catalogue: every skill the step-plan runner (and later the LLM) can call.
 * A skill is added here only once it passes its live test.
 */
export const ALL_SKILLS: SkillDefinition[] = [craftSkill, goToSkill, placeSkill, equipSkill, eatSkill, storeSkill, takeSkill, chopTreeSkill, mineSkill, collectDropsSkill, useStationSkill, useBlockSkill, inspectContainerSkill, comeToSkill, followSkill, giveSkill, guardSkill, huntSkill, exploreForSkill, rememberPlaceSkill, recoverItemsSkill, obtainSkill, sleepSkill, shelterSkill, descendSkill, clearSkill, buildSkill, farmSkill, sortStorageSkill, interactEntitySkill, fishSkill, portalSkill, barterSkill, locateStrongholdSkill, fightDragonSkill, restSkill];

export function buildRegistry(skills: SkillDefinition[] = ALL_SKILLS): SkillRegistry {
  const registry: SkillRegistry = new Map();
  for (const s of skills) {
    if (registry.has(s.name)) throw new Error(`Duplicate skill name: ${s.name}`);
    registry.set(s.name, s);
  }
  return registry;
}

/** One line per skill, for the LLM's catalogue and for humans. */
export function describeSkills(registry: SkillRegistry): string {
  return [...registry.values()].map((s) => `- ${s.summary}`).join('\n');
}
