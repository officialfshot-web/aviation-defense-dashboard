import { describe, it, expect } from 'vitest';
import { AIRBASES, SORTIE, basesFor, nextFlight, launch, stepSortie, etaSeconds, fixAt, Sortie, TargetFix } from './intercept';
import { haversineDistance } from './threatIntel';
import { offset } from './geo';
import { scenarioAircraftAt, scenarioRemoteIdAt, SCENARIO_BASE, INTRUDER, INTRUDER_TRACK_ID, DRONE, SCENARIO_LENGTH_S } from './scenario';
import { aircraftToAssets } from './realtime';
import { idPoints, scramblePoints, truthFor, DRILL_POINTS } from './drill';

const KELLY = AIRBASES.find(b => b.id === 'KSKF')!;

function fly(s: Sortie, target: (t: number) => TargetFix | null, seconds: number, dt = 0.5) {
  let vidAt: number | null = null;
  for (let t = 0; t < seconds; t += dt) {
    const r = stepSortie(s, target(t), KELLY, dt);
    s = r.sortie;
    if (r.vidNow) vidAt = t;
  }
  return { s, vidAt };
}

describe('alert bases', () => {
  it('picks the nearest real base for a preset, nearest first', () => {
    expect(basesFor(SCENARIO_BASE)[0].id).toBe('KSKF');
    expect(basesFor({ lat: 25.7959, lng: -80.287 })[0].id).toBe('KHST');
  });

  it('falls back to a simulated pad when no base is in range', () => {
    const [pad] = basesFor({ lat: -33.9, lng: 18.4 });
    expect(pad.id).toBe('PAD');
    expect(pad.lat).toBe(-33.9);
  });

  it('hands out each flight once, then moves to the next base', () => {
    const bases = basesFor(SCENARIO_BASE);
    const a = nextFlight(bases, [])!;
    const s1 = launch(a.base, a.callsign, 'T1', SCENARIO_BASE);
    const b = nextFlight(bases, [s1])!;
    expect(b.callsign).not.toBe(a.callsign);
    const s2 = launch(b.base, b.callsign, 'T2', SCENARIO_BASE);
    expect(nextFlight([KELLY], [s1, s2])).toBeNull();
    expect(nextFlight([KELLY], [{ ...s1, status: 'landed' }, s2])?.callsign).toBe(s1.callsign);
  });
});

describe('sortie flight', () => {
  const target = offset(KELLY.lat, KELLY.lng, 0, 30000);
  const still: TargetFix = { ...target, heading: 90, speedKts: 0 };

  it('waits out the launch delay, then reaches visual ID close to the predicted time', () => {
    const s = launch(KELLY, 'LONESTAR 1', 'T1', still);
    const eta = etaSeconds(KELLY, still);
    const { s: after, vidAt } = fly(s, () => still, 120);
    expect(after.vid).toBe(true);
    expect(after.status).toBe('on-station');
    expect(vidAt!).toBeGreaterThan(SORTIE.launchDelayS);
    expect(Math.abs(vidAt! - eta)).toBeLessThan(2);
  });

  it('shadows the target from behind once on station', () => {
    const moving: TargetFix = { ...target, heading: 90, speedKts: 150 };
    const { s } = fly(launch(KELLY, 'LONESTAR 1', 'T1', moving), () => moving, 120);
    expect(haversineDistance(s.lat, s.lng, moving.lat, moving.lng)).toBeCloseTo(SORTIE.trailM, -1);
  });

  it('returns to base and lands when the track is lost', () => {
    const { s: onStation } = fly(launch(KELLY, 'LONESTAR 1', 'T1', still), () => still, 120);
    const { s } = fly(onStation, () => null, 200);
    expect(s.status).toBe('landed');
    expect(haversineDistance(s.lat, s.lng, KELLY.lat, KELLY.lng)).toBeLessThan(1);
  });

  it('dead-reckons a stale track forward, capped at 15 s', () => {
    const a = { position: { lat: 29.4, lng: -98.5 }, heading: 90, speed: 200, lastUpdate: 0 };
    const at10 = fixAt(a, 10_000);
    const at60 = fixAt(a, 60_000);
    expect(haversineDistance(29.4, -98.5, at10.lat, at10.lng)).toBeCloseTo(200 * 0.514444 * 10, -1);
    expect(haversineDistance(29.4, -98.5, at60.lat, at60.lng)).toBeCloseTo(200 * 0.514444 * 15, -1);
  });
});

describe('scripted drill', () => {
  const intruderAt = (t: number, orders = {}) => scenarioAircraftAt(t, orders).find(a => a.hex === INTRUDER.hex);
  const rangeKm = (p: { lat: number | null; lon: number | null }) => haversineDistance(SCENARIO_BASE.lat, SCENARIO_BASE.lng, p.lat!, p.lon!) / 1000;

  it('the intruder is a non-cooperative VFR aircraft named by registration', () => {
    const [a] = aircraftToAssets([intruderAt(30)!]);
    expect(a.id).toBe(INTRUDER_TRACK_ID);
    expect(a.name).toBe('N7834Q');
    expect(a.metadata?.cooperative).toBe(false);
    expect(truthFor(a)).toBe('unknown');
  });

  it('left alone, the intruder enters restricted airspace before the scenario ends', () => {
    expect(rangeKm(intruderAt(30)!)).toBeGreaterThan(15);
    expect(rangeKm(intruderAt(SCENARIO_LENGTH_S)!)).toBeLessThan(15);
  });

  it('a scramble at 0:25 from the nearest base gets eyes on it before restricted airspace', () => {
    let s = launch(KELLY, 'LONESTAR 1', INTRUDER_TRACK_ID, { lat: intruderAt(25)!.lat!, lng: intruderAt(25)!.lon! });
    let vidT: number | null = null;
    for (let t = 25; t < SCENARIO_LENGTH_S && vidT === null; t += 0.5) {
      const a = intruderAt(t)!;
      const r = stepSortie(s, { lat: a.lat!, lng: a.lon!, heading: a.track!, speedKts: a.gs! }, KELLY, 0.5);
      s = r.sortie;
      if (r.vidNow) vidT = t;
    }
    expect(vidT).not.toBeNull();
    expect(rangeKm(intruderAt(vidT!)!)).toBeGreaterThan(15);
  });

  it('an escort order turns the intruder away from the base', () => {
    const orders = { [INTRUDER_TRACK_ID]: { kind: 'escort' as const, at: 80 } };
    expect(rangeKm(intruderAt(170, orders)!)).toBeGreaterThan(rangeKm(intruderAt(80, orders)!));
    expect(intruderAt(80, orders)).toEqual(intruderAt(80));
  });

  it('a police notification grounds the drone after the response time', () => {
    const at = 50;
    const orders = { [`RID-${DRONE.uasId}`]: { kind: 'police' as const, at } };
    expect(scenarioRemoteIdAt(at + DRONE.policeResponseS - 1, 0, orders)).toHaveLength(1);
    expect(scenarioRemoteIdAt(at + DRONE.policeResponseS, 0, orders)).toHaveLength(0);
  });

  it('scores identification and scrambles against known truth only', () => {
    const [intruder] = aircraftToAssets([intruderAt(30)!]);
    const [airliner] = aircraftToAssets([{ ...intruderAt(30)!, hex: 'abc123', flight: 'SWA1234', squawk: '4521' }]);
    expect(idPoints(intruder, 'unknown')).toBe(DRILL_POINTS.correctId);
    expect(idPoints(intruder, 'civilian')).toBe(DRILL_POINTS.wrongId);
    expect(idPoints(airliner, 'civilian')).toBe(DRILL_POINTS.correctId);
    expect(scramblePoints(intruder)).toBe(DRILL_POINTS.scramble);
    expect(scramblePoints(airliner)).toBe(DRILL_POINTS.wastedScramble);
  });
});
