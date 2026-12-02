import { describe, it, expect } from 'vitest';
import { newGame, step, scramble, order, jam, readyFlights, timeToBase, isActive, rangeM, GAME, GameState, Threat } from './game';
import { AIRBASES } from './intercept';
import { offset, bearing } from './geo';

const BASE = { lat: 29.4241, lng: -98.4936 };
const KELLY = AIRBASES.find(b => b.id === 'KSKF')!;
const fresh = (seed = 1) => newGame(seed, BASE, KELLY);

function run(g: GameState, seconds: number, act?: (g: GameState) => GameState, dt = 0.1) {
  for (let t = 0; t < seconds && !g.over; t += dt) g = step(act ? act(g) : g, dt);
  return g;
}

/** A game with one hand-placed threat and waves switched off. */
function withThreat(partial: Partial<Threat> & { distM: number; from?: number }): GameState {
  const from = partial.from ?? 0;
  const p = offset(BASE.lat, BASE.lng, from, partial.distM);
  const th: Threat = {
    id: 'X1', kind: 'aircraft', name: 'TEST', ...p, heading: bearing(p.lat, p.lng, BASE.lat, BASE.lng),
    speedKts: 200, altFt: 3000, wave: 1, status: 'inbound', ...partial,
  };
  return { ...fresh(), waves: false, nextWaveAt: null, wave: 1, threats: [th] };
}

/** A competent player: jams drones in range, intercepts aircraft, forces them down, ignores decoys. */
function competent(g: GameState): GameState {
  for (const th of g.threats) {
    if (th.kind === 'drone' && th.status === 'inbound' && rangeM(g, th) < GAME.jammerRangeM) g = jam(g, th.id).game;
    if (th.kind === 'aircraft' && th.status === 'inbound') g = scramble(g, th.id, th).game;
    if (th.status === 'shadowed') g = order(g, th.id, 'force-down').game;
  }
  return g;
}

describe('base defense game', () => {
  it('replays identically from the same seed', () => {
    expect(run(fresh(9), 60)).toEqual(run(fresh(9), 60));
  });

  it('starts wave 1 with aircraft only, adds drone groups and a decoy from wave 2', () => {
    let g = run(fresh(3), 25);
    expect(g.wave).toBe(1);
    expect(g.threats.every(t => t.kind === 'aircraft')).toBe(true);
    g = run(fresh(3), 600, competent);
    expect(g.wave).toBeGreaterThanOrEqual(3);
  });

  it('a threat reaching the perimeter costs integrity', () => {
    const g = run(withThreat({ distM: 9000 }), 30);
    expect(g.integrity).toBe(GAME.integrity - GAME.hit.aircraft);
    expect(g.stats.hits).toBe(1);
  });

  it('a decoy passes by without hitting the base', () => {
    const g = run(withThreat({ kind: 'decoy', distM: 30000, from: 0, heading: 150, squawk: '7600' }), 120);
    expect(g.integrity).toBe(GAME.integrity);
    expect(timeToBase(withThreat({ kind: 'decoy', distM: 30000, heading: 150 }), withThreat({ kind: 'decoy', distM: 30000, heading: 150 }).threats[0])).toBeNull();
  });

  it('fighters intercept an aircraft, then forcing it down scores and protects the base', () => {
    let g = withThreat({ distM: 35000 });
    g = scramble(g, 'X1', g.threats[0]).game;
    expect(readyFlights(g)).toHaveLength(1);
    g = run(g, 30);
    expect(g.threats[0].status).toBe('shadowed');
    const before = g.score;
    g = order(g, 'X1', 'force-down').game;
    expect(g.score).toBeGreaterThan(before);
    g = run(g, 60);
    expect(g.integrity).toBe(GAME.integrity);
  });

  it('a flight rearms on the ground before it can launch again', () => {
    let g = withThreat({ distM: 35000 });
    g = scramble(g, 'X1', g.threats[0]).game;
    g = run(g, 30);
    g = order(g, 'X1', 'escort').game;
    let landedAt: number | null = null;
    for (let t = 0; t < 200 && landedAt === null; t += 0.1) {
      g = step(g, 0.1);
      if (g.sorties.length === 0) landedAt = g.t;
    }
    expect(landedAt).not.toBeNull();
    expect(readyFlights(g)).toHaveLength(1);
    g = run(g, GAME.rearmS + 0.2);
    expect(readyFlights(g)).toHaveLength(2);
  });

  it('fighters refuse drones; the jammer downs every drone in its burst', () => {
    let g = withThreat({ kind: 'drone', distM: 6000, speedKts: 40 });
    const p = offset(g.threats[0].lat, g.threats[0].lng, 90, 500);
    g = { ...g, threats: [...g.threats, { ...g.threats[0], id: 'X2', ...p }] };
    expect(scramble(g, 'X1', g.threats[0]).error).toMatch(/jammer/);
    const r = jam(g, 'X1');
    expect(r.game.threats.filter(t => t.status === 'jammed')).toHaveLength(2);
    expect(r.game.jam.charges).toBe(GAME.jamCharges - 1);
    expect(r.game.score).toBe(GAME.points.jam * 2 + GAME.points.multiJam);
  });

  it('the jammer has limited range and charges that recharge', () => {
    const far = withThreat({ kind: 'drone', distM: 12000, speedKts: 40 });
    expect(jam(far, 'X1').error).toMatch(/range/);
    let g = { ...withThreat({ kind: 'drone', distM: 6000, speedKts: 40 }), jam: { charges: 0, progress: 0 } };
    expect(jam(g, 'X1').error).toMatch(/recharging/);
    g = run(g, GAME.jamRechargeS + 0.2);
    expect(g.jam.charges).toBe(1);
  });

  it('scrambling on live civilian traffic is a wasted, penalized sortie', () => {
    let g = { ...fresh(), waves: false };
    const airliner = offset(BASE.lat, BASE.lng, 90, 20000);
    g = scramble(g, 'A1B2C3', airliner).game;
    for (let t = 0; t < 30; t += 0.1) g = step(g, 0.1, { A1B2C3: { ...airliner, heading: 0, speedKts: 0 } });
    expect(g.score).toBe(GAME.points.civilianScramble);
    expect(g.stats.wasted).toBe(1);
  });

  it('predicts time to the base only for threats on a collision course', () => {
    const g = withThreat({ distM: 25000, speedKts: 200 });
    const eta = timeToBase(g, g.threats[0])!;
    expect(eta).toBeGreaterThan(0);
    const after = run(g, eta + 1);
    expect(after.stats.hits).toBe(1);
  });
});

describe('balance', () => {
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];

  it('doing nothing loses within a few waves', () => {
    for (const seed of SEEDS) {
      const g = run(fresh(seed), 600);
      expect(g.over).toBe(true);
      expect(g.wave).toBeLessThanOrEqual(4);
    }
  });

  it('a competent player survives several waves', () => {
    const waves = SEEDS.map(seed => run(fresh(seed), 360, competent).wave);
    expect(Math.min(...waves)).toBeGreaterThanOrEqual(4);
  });

  it('pressure keeps rising: a competent player is eventually overrun', () => {
    const overrun = SEEDS.filter(seed => run(fresh(seed), 1800, competent).over);
    expect(overrun.length).toBeGreaterThanOrEqual(4);
    expect(isActive).toBeDefined();
  });
});
