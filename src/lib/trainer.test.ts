import { describe, it, expect } from 'vitest';
import { newGame, step, label, scramble, resolve, debrief, RULES, Game, Contact } from './trainer';

const run = (g: Game, seconds: number, dt = 0.1) => {
  for (let t = 0; t < seconds && !g.over; t += dt) g = step(g, dt);
  return g;
};

/** A game with one hand-placed contact, so each rule can be tested in isolation. */
function withContact(c: Partial<Contact>): Game {
  const g = newGame(1);
  return {
    ...g,
    nextSpawnAt: Infinity,
    contacts: [{
      id: 'T01', x: 0, y: 30, heading: 180, speedKts: 300, flightPlan: 'none', iff: 'none',
      truth: 'unknown', spawnedAt: 0, status: 'active', vid: false, ...c,
    }],
  };
}

describe('trainer simulation', () => {
  it('replays identically from the same seed', () => {
    expect(run(newGame(42), 60)).toEqual(run(newGame(42), 60));
    expect(run(newGame(42), 60).contacts).not.toEqual(run(newGame(7), 60).contacts);
  });

  it('spawns a mix of traffic at the edge of radar coverage', () => {
    const g = run(newGame(3), RULES.shiftSeconds);
    expect(g.spawned).toBeGreaterThan(10);
    const truths = new Set(g.contacts.map(c => c.truth));
    expect(truths).toEqual(new Set(['civilian', 'friendly', 'unknown']));
  });

  it('keeps civilian traffic clear of the restricted zone', () => {
    const g = run(newGame(11), RULES.shiftSeconds);
    const civ = g.contacts.filter(c => c.truth === 'civilian');
    expect(civ.length).toBeGreaterThan(0);
    // closest approach of the straight-line path to the base
    for (const c of civ) {
      const h = (c.heading * Math.PI) / 180;
      expect(Math.abs(c.x * Math.cos(h) - c.y * Math.sin(h))).toBeGreaterThan(RULES.restrictedKm);
    }
    expect(g.events.filter(e => e.kind === 'breach').every(e => g.contacts.find(c => c.id === e.contactId)?.truth === 'unknown')).toBe(true);
  });

  it('counts an unidentified contact reaching the perimeter as a breach', () => {
    const g = run(withContact({}), 120);
    expect(g.breaches).toBe(1);
    expect(g.contacts[0].status).toBe('breached');
    expect(g.score).toBe(RULES.points.breach);
  });

  it('scores only the first label, with a speed bonus when right', () => {
    let g = withContact({ spawnedAt: 0 });
    g = { ...g, t: 5 };
    g = label(g, 'T01', 'unknown');
    expect(g.score).toBe(RULES.points.correct + RULES.points.fastBonusMax - 10);
    const before = g.score;
    g = label(g, 'T01', 'civilian');
    expect(g.score).toBe(before);
    expect(g.contacts[0].firstLabel).toBe('unknown');
  });

  it('penalizes a wrong first label', () => {
    const g = label(withContact({ truth: 'civilian' }), 'T01', 'friendly');
    expect(g.score).toBe(RULES.points.wrong);
  });

  it('scrambles an interceptor that gets a visual ID, and an escort resolves the contact', () => {
    let g = scramble(withContact({}), 'T01');
    expect(g.interceptors[0].status).toBe('outbound');
    expect(scramble(g, 'T01')).toBe(g); // already has an interceptor
    while (!g.contacts[0].vid && g.t < 30) g = step(g, 0.1);
    expect(g.contacts[0].vid).toBe(true);
    expect(g.breaches).toBe(0);
    g = resolve(g, 'T01', 'escort');
    expect(g.score).toBe(RULES.points.resolved);
    expect(g.contacts[0].status).toBe('escorting');
    g = run(g, 120);
    expect(g.breaches).toBe(0);
    expect(g.interceptors[0].status).toBe('ready');
  });

  it('charges a wasted sortie for intercepting verifiable traffic', () => {
    let g = run(scramble(withContact({ truth: 'civilian', heading: 90 }), 'T01'), 30);
    expect(g.contacts[0].vid).toBe(true);
    g = resolve(g, 'T01', 'release');
    expect(g.score).toBe(RULES.points.wastedSortie);
  });

  it('cannot resolve before a visual ID', () => {
    const g = withContact({});
    expect(resolve(g, 'T01', 'escort')).toBe(g);
  });

  it('only two interceptors are on alert', () => {
    let g = withContact({});
    g = { ...g, contacts: [...g.contacts, { ...g.contacts[0], id: 'T02' }, { ...g.contacts[0], id: 'T03' }] };
    g = scramble(scramble(scramble(g, 'T01'), 'T02'), 'T03');
    expect(g.interceptors.every(i => i.status === 'outbound')).toBe(true);
    expect(g.contacts[2].interceptorId).toBeUndefined();
  });

  it('ends in a loss at three breaches and a win when the shift runs out', () => {
    let lost = withContact({});
    lost = { ...lost, contacts: ['T01', 'T02', 'T03'].map((id, i) => ({ ...lost.contacts[0], id, x: i })) };
    expect(run(lost, 120).over).toBe('lost');
    expect(run({ ...newGame(5), nextSpawnAt: Infinity }, RULES.shiftSeconds + 1).over).toBe('won');
  });

  it('debriefs accuracy, misses and time to classify', () => {
    let g = withContact({});
    g = { ...g, contacts: [...g.contacts, { ...g.contacts[0], id: 'T02', truth: 'civilian' }] };
    g = { ...g, t: 4 };
    g = label(label(g, 'T01', 'unknown'), 'T02', 'friendly');
    const d = debrief(g);
    expect(d.accuracy).toBe(0.5);
    expect(d.labeled).toBe(2);
    expect(d.meanSecondsToLabel).toBe(4);
  });
});

describe('balance', () => {
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  /** Plays by the rules in the briefing: read the cues, intercept what cannot be verified. */
  function playByTheBook(g: Game): Game {
    for (const c of g.contacts) {
      if (c.status !== 'active') continue;
      if (!c.label) {
        const call = c.iff === 'valid' ? 'friendly' : c.flightPlan === 'filed' && c.callsign ? 'civilian' : 'unknown';
        g = label(g, c.id, call);
      }
      if (c.label === 'unknown' && !c.interceptorId) g = scramble(g, c.id);
      if (c.vid) g = resolve(g, c.id, c.truth === 'unknown' ? 'escort' : 'release');
    }
    return g;
  }

  it('an unattended shift loses: ignoring the scope is not a winning strategy', () => {
    const losses = SEEDS.filter(seed => run(newGame(seed), RULES.shiftSeconds + 1).over === 'lost');
    expect(losses.length).toBeGreaterThanOrEqual(8);
  });

  it('following the briefed identification rules wins', () => {
    const results = SEEDS.map(seed => {
      let g = newGame(seed);
      while (!g.over) g = step(playByTheBook(g), 0.1);
      return g;
    });
    expect(results.filter(g => g.over === 'won').length).toBeGreaterThanOrEqual(8);
    expect(results.every(g => debrief(g).accuracy === 1)).toBe(true);
  });
});
