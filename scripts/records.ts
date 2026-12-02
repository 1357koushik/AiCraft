/**
 * Lifetime pass records per scenario and seed, from every judged run folder.
 *
 *   npm run records                 all scenarios
 *   npm run records -- guard_night  scenarios whose id contains "guard_night"
 */
import path from 'path';
import { formatRecords, readRunRecords, summarizeRecords } from '../src/harness/records.js';
import { logDir } from '../src/utils/paths.js';

const filter = process.argv[2];
const records = readRunRecords(path.resolve(logDir('runs'))).filter((r) => !filter || r.scenario.includes(filter));
console.log(formatRecords(summarizeRecords(records)));
console.log(`\n${records.length} runs. Last runs: oldest first, P pass, F fail, E error, A assisted, U unverified.`);
