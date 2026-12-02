/**
 * Airspace identification trainer: a deterministic, seeded simulation of the air-policing
 * identification workflow. The operator classifies radar contacts from the cues a real
 * controller has (transponder, flight plan, IFF, kinematics) and scrambles interceptors to
 * get a visual identification when the cues are not enough. An intercept ends in an escort
 * out of the area or a diversion to land. Nothing is engaged.
 *
 * Pure functions only: same seed + same actions = same shift, so every run can be replayed
 * and debriefed.
 */

export type Truth = 'civilian' | 'friendly' | 'unknown';
export type ContactStatus = 'active' | 'escorting' | 'diverting' | 'landed' | 'exited' | 'breached';

export interface Contact {
  id: string;
  callsign?: string;
  x: number;          // km east of the base
  y: number;          // km north of the base
  heading: number;    // degrees true
  speedKts: number;
  altFt?: number;     // undefined = primary radar only, no altitude reply
  squawk?: string;
  flightPlan: 'filed' | 'none' | 'deviating';
  iff: 'valid' | 'none';
  truth: Truth;
  label?: Truth;
  firstLabel?: Truth;
  labeledAt?: number;
  spawnedAt: number;
  status: ContactStatus;
  vid: boolean;       // visually identified by an interceptor
  interceptorId?: string;
}

export interface Interceptor {
  id: string;
  callsign: string;
  x: number;
  y: number;
  status: 'ready' | 'outbound' | 'on-station' | 'rtb';
  targetId?: string;
  airborneFor: number;
}

export type EventKind = 'spawn' | 'label' | 'scramble' | 'vid' | 'escort' | 'divert' | 'release' | 'breach' | 'exit' | 'land';

export interface GameEvent {
  t: number;
  kind: EventKind;
  contactId?: string;
  detail: string;
  points: number;
}

export interface Game {
  seed: number;
  t: number;          // seconds of shift elapsed (wall clock)
  rng: number;        // RNG state
  nextSpawnAt: number;
  spawned: number;
  contacts: Contact[];
  interceptors: Interceptor[];
  events: GameEvent[];
  score: number;
  breaches: number;
  over?: 'won' | 'lost';
}

export const RULES = {
  shiftSeconds: 240,
  maxBreaches: 3,
  timeScale: 8,              // sim seconds per wall second: unknowns reach the perimeter in ~45-90 s
  radarRangeKm: 60,
  perimeterKm: 5,
  restrictedKm: 15,
  interceptorKts: 900,
  vidRangeKm: 2,
  maxSortieSeconds: 60,      // wall seconds airborne before bingo fuel
  points: { correct: 100, fastBonusMax: 50, wrong: -100, resolved: 200, wastedSortie: -50, breach: -300 },
} as const;

const KTS_TO_KMS = 0.000514444;

// mulberry32: tiny seeded PRNG, returns [value in 0..1, next state]
function rand(state: number): [number, number] {
  let t = (state + 0x6d2b79f5) | 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return [((t ^ (t >>> 14)) >>> 0) / 4294967296, (state + 0x6d2b79f5) | 0];
}

export const rangeKm = (c: { x: number; y: number }) => Math.hypot(c.x, c.y);
const bearingTo = (fromX: number, fromY: number, toX: number, toY: number) =>
  ((Math.atan2(toX - fromX, toY - fromY) * 180) / Math.PI + 360) % 360;

export function newGame(seed: number): Game {
  return {
    seed,
    t: 0,
    rng: seed >>> 0,
    nextSpawnAt: 2,
    spawned: 0,
    contacts: [],
    interceptors: [
      { id: 'I1', callsign: 'VIPER 11', x: 0, y: 0, status: 'ready', airborneFor: 0 },
      { id: 'I2', callsign: 'VIPER 12', x: 0, y: 0, status: 'ready', airborneFor: 0 },
    ],
    events: [],
    score: 0,
    breaches: 0,
  };
}

const AIRLINES = ['SWA', 'AAL', 'UAL', 'DAL', 'SKW', 'ENY', 'FDX', 'UPS'];
const MILITARY = ['RCH', 'REACH', 'COBRA', 'TALON', 'BOXER'];

function spawnContact(g: Game): Game {
  let s = g.rng;
  const r = () => { const [v, n] = rand(s); s = n; return v; };
  const pick = <T,>(a: readonly T[]) => a[Math.floor(r() * a.length)];
  const roll = r();
  const truth: Truth = roll < 0.45 ? 'civilian' : roll < 0.65 ? 'friendly' : 'unknown';
  const angle = r() * 360;
  const x = Math.sin((angle * Math.PI) / 180) * (RULES.radarRangeKm - 2);
  const y = Math.cos((angle * Math.PI) / 180) * (RULES.radarRangeKm - 2);
  const inbound = bearingTo(x, y, 0, 0);
  const id = `T${String(g.spawned + 1).padStart(2, '0')}`;
  const num = () => String(100 + Math.floor(r() * 8900));
  // Discrete codes in octal digits, avoiding 1200 and the 7x00 emergency codes
  const discrete = () => {
    let code = '';
    do { code = Array.from({ length: 4 }, () => Math.floor(r() * 8)).join(''); } while (/^(1200|7[567]00)$/.test(code));
    return code;
  };

  let c: Contact;
  if (truth === 'civilian') {
    const radioFail = r() < 0.15; // a lost-comms airliner still on its filed plan: odd squawk, still civilian
    const offset = (r() < 0.5 ? -1 : 1) * (25 + r() * 15); // passes well clear of the restricted zone
    c = { id, callsign: `${pick(AIRLINES)}${num()}`, x, y, heading: (inbound + offset + 360) % 360,
      speedKts: 280 + Math.floor(r() * 180), altFt: 9000 + Math.floor(r() * 26) * 1000,
      squawk: radioFail ? '7600' : discrete(), flightPlan: 'filed', iff: 'none', truth, spawnedAt: g.t, status: 'active', vid: false };
  } else if (truth === 'friendly') {
    c = { id, callsign: `${pick(MILITARY)}${Math.floor(10 + r() * 89)}`, x, y, heading: (inbound + (r() - 0.5) * 10 + 360) % 360,
      speedKts: 250 + Math.floor(r() * 150), altFt: 6000 + Math.floor(r() * 15) * 1000,
      squawk: discrete(), flightPlan: 'filed', iff: 'valid', truth, spawnedAt: g.t, status: 'active', vid: false };
  } else {
    const variant = Math.floor(r() * 3);
    const base = { id, x, y, heading: (inbound + (r() - 0.5) * 16 + 360) % 360, iff: 'none' as const, truth, spawnedAt: g.t, status: 'active' as const, vid: false };
    c = variant === 0
      // VFR code, no flight plan, low and slow straight at the base
      ? { ...base, squawk: '1200', flightPlan: 'none', speedKts: 140 + Math.floor(r() * 60), altFt: 1500 + Math.floor(r() * 10) * 100 }
      : variant === 1
        // transponder off: primary return only
        ? { ...base, flightPlan: 'none', speedKts: 160 + Math.floor(r() * 120) }
        // has a callsign and code, but has left its filed route toward the base
        : { ...base, callsign: `N${num()}${'ABCDEFGH'[Math.floor(r() * 8)]}`, squawk: discrete(), flightPlan: 'deviating', speedKts: 200 + Math.floor(r() * 100), altFt: 4000 + Math.floor(r() * 30) * 100 };
  }
  const gap = 8 + r() * 6;
  return {
    ...g,
    rng: s,
    spawned: g.spawned + 1,
    nextSpawnAt: g.t + gap,
    contacts: [...g.contacts, c],
    events: [...g.events, { t: g.t, kind: 'spawn', contactId: id, detail: `${c.callsign ?? id} on radar`, points: 0 }],
  };
}

function moveToward(p: { x: number; y: number }, tx: number, ty: number, km: number) {
  const d = Math.hypot(tx - p.x, ty - p.y);
  if (d <= km) return { x: tx, y: ty };
  return { x: p.x + ((tx - p.x) / d) * km, y: p.y + ((ty - p.y) / d) * km };
}

/** Advance the shift by dt wall seconds. */
export function step(game: Game, dt: number): Game {
  if (game.over) return game;
  let g: Game = { ...game, t: game.t + dt };
  if (g.t >= g.nextSpawnAt && g.t < RULES.shiftSeconds - 45) g = spawnContact(g);

  const events: GameEvent[] = [];
  let score = g.score;
  let breaches = g.breaches;
  const simDt = dt * RULES.timeScale;

  const contacts = g.contacts.map(c => {
    if (c.status !== 'active' && c.status !== 'escorting' && c.status !== 'diverting') return c;
    const km = c.speedKts * KTS_TO_KMS * simDt;
    const rad = (c.heading * Math.PI) / 180;
    const next = { ...c, x: c.x + Math.sin(rad) * km, y: c.y + Math.cos(rad) * km };
    const r = rangeKm(next);

    if (c.truth === 'friendly' && c.status === 'active' && r < 3) {
      events.push({ t: g.t, kind: 'land', contactId: c.id, detail: `${c.callsign} landed at base`, points: 0 });
      return { ...next, status: 'landed' as const };
    }
    if (c.truth === 'unknown' && c.status === 'active' && r < RULES.perimeterKm) {
      score += RULES.points.breach;
      breaches += 1;
      events.push({ t: g.t, kind: 'breach', contactId: c.id, detail: `${c.callsign ?? c.id} entered the base perimeter unidentified`, points: RULES.points.breach });
      return { ...next, status: 'breached' as const };
    }
    if (r > RULES.radarRangeKm + 2) {
      const status = c.status === 'diverting' ? 'landed' as const : 'exited' as const;
      events.push({ t: g.t, kind: 'exit', contactId: c.id, detail: `${c.callsign ?? c.id} left radar coverage`, points: 0 });
      return { ...next, status };
    }
    return next;
  });

  const interceptors = g.interceptors.map(i => {
    if (i.status === 'ready') return i;
    const km = RULES.interceptorKts * KTS_TO_KMS * simDt;
    const airborneFor = i.airborneFor + dt;
    const target = contacts.find(c => c.id === i.targetId);
    const targetGone = !target || ['landed', 'exited', 'breached'].includes(target.status);

    if (i.status === 'rtb' || targetGone || airborneFor > RULES.maxSortieSeconds) {
      const p = moveToward(i, 0, 0, km);
      if (p.x === 0 && p.y === 0) return { ...i, ...p, status: 'ready' as const, targetId: undefined, airborneFor: 0 };
      return { ...i, ...p, status: 'rtb' as const, airborneFor };
    }
    const p = moveToward(i, target.x, target.y, km);
    if (i.status === 'outbound' && Math.hypot(target.x - p.x, target.y - p.y) <= RULES.vidRangeKm) {
      const idx = contacts.findIndex(c => c.id === target.id);
      contacts[idx] = { ...target, vid: true };
      events.push({ t: g.t, kind: 'vid', contactId: target.id, detail: `${i.callsign} has eyes on ${target.callsign ?? target.id}: ${target.truth}`, points: 0 });
      return { ...i, ...p, status: 'on-station' as const, airborneFor };
    }
    return { ...i, ...p, airborneFor };
  });

  g = { ...g, contacts, interceptors, score, breaches, events: [...g.events, ...events] };
  if (breaches >= RULES.maxBreaches) return { ...g, over: 'lost' };
  if (g.t >= RULES.shiftSeconds) return { ...g, over: 'won' };
  return g;
}

/** Classify a contact. Only the first label is scored, faster earns a bonus. */
export function label(g: Game, contactId: string, as: Truth): Game {
  const c = g.contacts.find(x => x.id === contactId);
  if (!c || g.over || c.label === as) return g;
  let points = 0;
  let detail = `${c.callsign ?? c.id} classified ${as}`;
  if (!c.firstLabel) {
    const correct = as === c.truth;
    const secs = g.t - c.spawnedAt;
    points = correct ? RULES.points.correct + Math.max(0, Math.round(RULES.points.fastBonusMax - secs * 2)) : RULES.points.wrong;
    detail += correct ? ` in ${Math.round(secs)} s` : '';
  }
  return {
    ...g,
    score: g.score + points,
    contacts: g.contacts.map(x => x.id === contactId
      ? { ...x, label: as, firstLabel: x.firstLabel ?? as, labeledAt: x.labeledAt ?? g.t }
      : x),
    events: [...g.events, { t: g.t, kind: 'label', contactId, detail, points }],
  };
}

/** Send the nearest ready interceptor to a contact. Returns the game unchanged when none is ready. */
export function scramble(g: Game, contactId: string): Game {
  const c = g.contacts.find(x => x.id === contactId);
  if (!c || g.over || c.status !== 'active' || c.interceptorId) return g;
  const i = g.interceptors.find(x => x.status === 'ready');
  if (!i) return g;
  return {
    ...g,
    interceptors: g.interceptors.map(x => x.id === i.id ? { ...x, status: 'outbound' as const, targetId: c.id, airborneFor: 0 } : x),
    contacts: g.contacts.map(x => x.id === c.id ? { ...x, interceptorId: i.id } : x),
    events: [...g.events, { t: g.t, kind: 'scramble', contactId: c.id, detail: `${i.callsign} scrambled to ${c.callsign ?? c.id}`, points: 0 }],
  };
}

/**
 * After visual identification: escort the contact out, divert it to land, or release it.
 * Resolving an unknown scores; spending a sortie on traffic that was already verifiable costs.
 */
export function resolve(g: Game, contactId: string, action: 'escort' | 'divert' | 'release'): Game {
  const c = g.contacts.find(x => x.id === contactId);
  if (!c || g.over || !c.vid || c.status !== 'active') return g;
  const name = c.callsign ?? c.id;
  let points = 0;
  let status: ContactStatus = 'active';
  let heading = c.heading;
  let detail = '';
  if (action === 'release') {
    points = c.truth === 'unknown' ? 0 : RULES.points.wastedSortie;
    detail = `${name} released${c.truth === 'unknown' ? ' while still unidentified' : ', sortie was not needed'}`;
  } else {
    points = c.truth === 'unknown' ? RULES.points.resolved : RULES.points.wastedSortie;
    status = action === 'escort' ? 'escorting' : 'diverting';
    heading = (bearingTo(0, 0, c.x, c.y) + (action === 'divert' ? 40 : 0)) % 360; // turn away from the base
    detail = `${name} ${action === 'escort' ? 'escorted out of the area' : 'diverted to land elsewhere'}`;
  }
  return {
    ...g,
    score: g.score + points,
    contacts: g.contacts.map(x => x.id === contactId ? { ...x, status, heading } : x),
    interceptors: g.interceptors.map(i => i.id === c.interceptorId ? { ...i, status: 'rtb' as const } : i),
    events: [...g.events, { t: g.t, kind: action, contactId, detail, points }],
  };
}

export interface Debrief {
  accuracy: number | null;   // share of first labels that were right
  labeled: number;
  missed: number;            // contacts that left or breached without a label
  meanSecondsToLabel: number | null;
  rows: { id: string; callsign: string; truth: Truth; label?: Truth; secondsToLabel?: number; intercepted: boolean; outcome: ContactStatus }[];
}

export function debrief(g: Game): Debrief {
  const rows = g.contacts.map(c => ({
    id: c.id,
    callsign: c.callsign ?? 'no callsign',
    truth: c.truth,
    label: c.firstLabel,
    secondsToLabel: c.labeledAt !== undefined ? Math.round(c.labeledAt - c.spawnedAt) : undefined,
    intercepted: c.vid,
    outcome: c.status,
  }));
  const labeled = rows.filter(r => r.label);
  const correct = labeled.filter(r => r.label === r.truth).length;
  const times = labeled.map(r => r.secondsToLabel!);
  return {
    accuracy: labeled.length ? correct / labeled.length : null,
    labeled: labeled.length,
    missed: rows.filter(r => !r.label && r.outcome !== 'active').length,
    meanSecondsToLabel: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
    rows,
  };
}
