import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { installVehicleFix } from '../../src/connection/vehicle_fix.js';

describe('getting out of a vehicle', () => {
  it('clears bot.vehicle when the vehicle no longer carries the bot, and leaves it while it does', () => {
    const client = new EventEmitter();
    const bot: any = Object.assign(new EventEmitter(), { _client: client, entity: { id: 7 }, vehicle: { id: 40 } });
    installVehicleFix(bot);
    client.emit('set_passengers', { entityId: 40, passengers: [7] });
    expect(bot.vehicle).not.toBeNull();
    client.emit('set_passengers', { entityId: 99, passengers: [] });
    expect(bot.vehicle).not.toBeNull();
    let dismounted = false;
    bot.on('dismount', () => (dismounted = true));
    client.emit('set_passengers', { entityId: 40, passengers: [] });
    expect(bot.vehicle).toBeNull();
    expect(dismounted).toBe(true);
  });
});
