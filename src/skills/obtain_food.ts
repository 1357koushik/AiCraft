/** Pure helpers for food/animal/mushroom gathering extracted from obtain.ts. */

/** The cooked meat each farm animal gives. */
export const COOKED_FROM: Record<string, string> = {
  cow: 'cooked_beef',
  mooshroom: 'cooked_beef',
  pig: 'cooked_porkchop',
  sheep: 'cooked_mutton',
  chicken: 'cooked_chicken',
};

/** The raw meat each farm animal drops. */
export const RAW_FROM: Record<string, string> = {
  cow: 'beef',
  mooshroom: 'beef',
  pig: 'porkchop',
  sheep: 'mutton',
  chicken: 'chicken',
};

export const RAW_MEATS = [...new Set(Object.values(RAW_FROM))];
export const COOKED_MEATS = ['cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken'];
/** What the food pseudo-item counts: cooked meat, or mushroom stew where there are no animals (the Nether). */
export const MEALS = [...COOKED_MEATS, 'mushroom_stew'];

/** hunt's search radius: the herd counted for food must be the one hunt will touch. */
export const HUNT_RADIUS = 46;

/** Walks out for animals, in turn: further than six walks of 64 to 96, which found none near seed 42's portal. */
export const FOOD_WALKS: Array<[number, number]> = [
  [64, 0], [0, 64], [-64, 0], [0, -64], [96, 96], [-96, -96], [128, 0], [0, 128], [-128, 0], [0, -128],
];

/**
 * The cooked meat of the nearest farm animal in sight (cooked beef when none is): what `obtain {item: "food"}` makes.
 * The ladder never gathered food; stage 3 on seed 7 starved to 2 health deep down and a skeleton finished it.
 */
export function foodFor(bot: any): string {
  const me = bot.entity?.position;
  let best: { item: string; d: number } | null = null;
  for (const e of Object.values(bot.entities ?? {}) as any[]) {
    const item = e?.name ? COOKED_FROM[e.name] : undefined;
    if (!item || !e.position || !me) continue;
    const d = e.position.distanceTo(me);
    if (!best || d < best.d) best = { item, d };
  }
  return best?.item ?? 'cooked_beef';
}

/** How many of each farm animal kind are within `radius` of the bot. */
export function herdsNear(bot: any, radius: number): Record<string, number> {
  const me = bot.entity?.position;
  const out: Record<string, number> = {};
  for (const e of Object.values(bot.entities ?? {}) as any[]) {
    if (!e?.name || !RAW_FROM[e.name] || !e.position || !me || e.position.distanceTo(me) > radius) continue;
    out[e.name] = (out[e.name] ?? 0) + 1;
  }
  return out;
}

/**
 * Whether `acquireFood` should forage mushrooms for stew after animal hunts come up short. In the Nether mushrooms
 * are common; in the overworld skip a 256-block mushroom hunt when no mushrooms are nearby and at least 8 meals are held (seed 7 stage 4).
 */
export function shouldSearchOverworldMushrooms(
  inNether: boolean,
  allMushroomsNear: boolean,
  anyMushroomNear: boolean,
  heldMeals: number,
  dayOverworld: boolean,
): boolean {
  if (inNether || allMushroomsNear) return true;
  return dayOverworld && (anyMushroomNear || heldMeals < 8);
}

/** Caps the second mushroom half by what is actually held of the first so mismatched biomes don't waste minutes roaming. */
export function mushroomPairCap(short: number, firstHeld: number): number {
  return Math.max(0, Math.min(short, firstHeld));
}
