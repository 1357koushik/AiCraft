import type { Bot } from 'mineflayer';

/**
 * mineflayer clears `bot.vehicle` only when a passengers packet lists the bot, or the vehicle disappears. On a dismount
 * the server sends the vehicle's new passenger list without the bot, so `bot.vehicle` stayed set after getting out of a
 * boat: the crossing reported it could not get out, broke the boat with nobody in it, and the stronghold search lost
 * its only boat. This clears it when the bot's vehicle no longer carries it.
 */
export function installVehicleFix(bot: Bot): void {
  (bot as any)._client?.on?.('set_passengers', (p: { entityId: number; passengers: number[] }) => {
    const v: any = (bot as any).vehicle;
    if (!v || !bot.entity || p.entityId !== v.id) return;
    if ((p.passengers ?? []).includes(bot.entity.id)) return;
    (bot as any).vehicle = null;
    bot.emit('dismount' as any, v);
  });
}
