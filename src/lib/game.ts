import { offset, bearing } from './geo';
import { haversineDistance } from './threatIntel';
import { stepSortie, launch, etaSeconds, SORTIE, type Airbase, type Sortie, type TargetFix } from './intercept';

/**
 * Base defense game. Waves of simulated intruders converge on a real base while real air
 * traffic flies overhead. Rogue aircraft are caught by alert fighters from the nearest real
 * fighter base and forced down or escorted out; drones are taken down by the base jammer.
 * Decoys look suspicious but are lost civilians; reading the cues is part of the game.
 *
 * Pure and seeded: the same seed and the same actions replay the same game.
 */

export const GAME = {
  timeScale: 4,             // sim seconds per real second
  perimeterM: 5000,
  spawnAircraftM: [34000, 42000],
  spawnDroneM: [10000, 13000],
  jammerRangeM: 9000,
  jamRadiusM: 1500,
  jamCharges: 3,
  jamRechargeS: 16,         // real seconds per charge
  rearmS: 12,               // real seconds on the ground after a sortie
  exitM: 45000,
  integrity: 100,
  hit: { aircraft: 34, drone: 12 },
  points: {
    intercept: 100, perKmOut: 4, forceDown: 120, escort: 80,
    jam: 40, multiJam: 25, decoyScramble: -60, civilianScramble: -150, waveClear: 150,
  },
};

const KTS_TO_MS = 0.514444;

export type ThreatKind = 'aircraft' | 'drone' | 'decoy';
export type ThreatStatus = 'inbound' | 'shadowed' | 'escorted' | 'forced-down' | 'jammed' | 'impact' | 'exited' | 'landed';

export interface Threat {
  id: string;
  kind: ThreatKind;
  name: string;
  lat: number;
  lng: number;
  heading: number;
  speedKts: number;
  altFt: number;
  squawk?: string;
  wave: number;
  status: ThreatStatus;
  endedAt?: number;          // real seconds, for fading out
}

export interface GameEvent { t: number; text: string; tone: 'good' | 'bad' | 'info'; points?: number }

export interface Burst { lat: number; lng: number; t: number }

export interface GameState {
  seed: number;
  rng: number;
  t: number;                 // real seconds since start
  base: { lat: number; lng: number };
  airbase: Airbase;
  wave: number;
  queue: { at: number; threat: Threat }[];
  nextWaveAt: number | null;
  threats: Threat[];
  sorties: Sortie[];
  rearm: Record<string, number>;   // callsign -> ready at t
  jam: { charges: number; progress: number };
  bursts: Burst[];
  integrity: number;
  score: number;
  stats: { stopped: number; hits: number; wasted: number; spawned: number };
  events: GameEvent[];
  over: boolean;
  paused: boolean;
  waves: boolean;            // off in tests that isolate one rule
}

// mulberry32
function rand(state: number): [number, number] {
  const next = (state + 0x6d2b79f5) | 0;
  let t = next;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return [((t ^ (t >>> 14)) >>> 0) / 4294967296, next];
}

export const isActive = (th: Threat) => th.status === 'inbound' || th.status === 'shadowed' || th.status === 'escorted' || th.status === 'forced-down';
export const rangeM = (g: { base: { lat: number; lng: number } }, p: { lat: number; lng: number }) => haversineDistance(g.base.lat, g.base.lng, p.lat, p.lng);

export function newGame(seed: number, base: { lat: number; lng: number }, airbase: Airbase): GameState {
  return {
    seed, rng: seed >>> 0, t: 0, base, airbase,
    wave: 0, queue: [], nextWaveAt: 3,
    threats: [], sorties: [], rearm: {},
    jam: { charges: GAME.jamCharges, progress: 0 },
    bursts: [],
    integrity: GAME.integrity, score: 0,
    stats: { stopped: 0, hits: 0, wasted: 0, spawned: 0 },
    events: [], over: false, paused: false, waves: true,
  };
}

const AIRLINES = ['SWA', 'AAL', 'UAL', 'DAL', 'SKW', 'ENY'];

/** Build the spawn queue for wave n: more and faster threats each wave, drones in groups. */
function buildWave(g: GameState, n: number): GameState {
  let s = g.rng;
  const r = () => { const [v, next] = rand(s); s = next; return v; };
  const between = ([a, b]: number[]) => a + r() * (b - a);
  const queue: { at: number; threat: Threat }[] = [];
  let spawned = g.stats.spawned;
  const id = () => `T${++spawned}`;
  const speedUp = 1 + (n - 1) * 0.08;

  const aircraft = 1 + Math.floor(n / 2);
  for (let i = 0; i < aircraft; i++) {
    const from = r() * 360;
    const p = offset(g.base.lat, g.base.lng, from, between(GAME.spawnAircraftM));
    const dark = r() < 0.5;
    queue.push({ at: g.t + 2 + r() * 16, threat: {
      id: id(), kind: 'aircraft', name: dark ? `UNKNOWN ${spawned}` : `N${100 + Math.floor(r() * 899)}${'ABCDEFGHJK'[Math.floor(r() * 10)]}`,
      ...p, heading: (bearing(p.lat, p.lng, g.base.lat, g.base.lng) + (r() - 0.5) * 6 + 360) % 360,
      speedKts: Math.round((170 + r() * 80) * speedUp), altFt: 1500 + Math.round(r() * 45) * 100,
      squawk: dark ? undefined : '1200', wave: n, status: 'inbound',
    } });
  }

  const groups = n >= 2 ? Math.ceil((n - 1) / 2) : 0;
  for (let gi = 0; gi < groups; gi++) {
    const from = r() * 360;
    const size = Math.min(6, 2 + Math.floor(n / 2));
    const center = offset(g.base.lat, g.base.lng, from, between(GAME.spawnDroneM));
    const at = g.t + 4 + r() * 14;
    for (let k = 0; k < size; k++) {
      const p = offset(center.lat, center.lng, r() * 360, r() * 900);
      queue.push({ at: at + k * 0.4, threat: {
        id: id(), kind: 'drone', name: `UAS ${spawned}`,
        ...p, heading: (bearing(p.lat, p.lng, g.base.lat, g.base.lng) + (r() - 0.5) * 8 + 360) % 360,
        speedKts: Math.round((40 + r() * 20) * speedUp), altFt: 200 + Math.round(r() * 3) * 100,
        wave: n, status: 'inbound',
      } });
    }
  }

  if (n >= 2) {
    // A lost airliner: suspicious squawk, but on a route that passes well clear of the base
    const from = r() * 360;
    const p = offset(g.base.lat, g.base.lng, from, between(GAME.spawnAircraftM));
    const miss = (r() < 0.5 ? -1 : 1) * (22 + r() * 12);
    queue.push({ at: g.t + 3 + r() * 14, threat: {
      id: id(), kind: 'decoy', name: `${AIRLINES[Math.floor(r() * AIRLINES.length)]}${100 + Math.floor(r() * 8900)}`,
      ...p, heading: (bearing(p.lat, p.lng, g.base.lat, g.base.lng) + miss + 360) % 360,
      speedKts: Math.round(250 + r() * 60), altFt: 9000 + Math.round(r() * 20) * 500,
      squawk: '7600', wave: n, status: 'inbound',
    } });
  }

  return {
    ...g, rng: s, wave: n, nextWaveAt: null,
    queue: queue.sort((a, b) => a.at - b.at),
    stats: { ...g.stats, spawned },
    events: [...g.events, { t: g.t, tone: 'info', text: `Wave ${n}: ${aircraft} aircraft${groups ? `, ${groups} drone group${groups > 1 ? 's' : ''}` : ''} inbound` }],
  };
}

const fixOf = (th: Threat): TargetFix => ({ lat: th.lat, lng: th.lng, heading: th.heading, speedKts: th.speedKts });

/** Advance the game by dt real seconds. `traffic` holds live aircraft positions a sortie may chase. */
export function step(game: GameState, dt: number, traffic: Record<string, TargetFix> = {}): GameState {
  if (game.over || game.paused) return game;
  let g: GameState = { ...game, t: game.t + dt };
  const simDt = dt * GAME.timeScale;
  const events: GameEvent[] = [];
  let score = g.score;
  let integrity = g.integrity;
  const stats = { ...g.stats };
  const add = (text: string, tone: GameEvent['tone'], points = 0) => {
    score += points;
    events.push({ t: g.t, text, tone, points: points || undefined });
  };

  if (g.waves && g.nextWaveAt !== null && g.t >= g.nextWaveAt) g = buildWave(g, g.wave + 1);
  const due = g.queue.filter(q => q.at <= g.t);
  let threats = [...g.threats, ...due.map(q => q.threat)];
  const queue = g.queue.filter(q => q.at > g.t);

  // Move threats
  threats = threats.map(th => {
    if (!isActive(th)) return th;
    let heading = th.heading;
    if (th.status === 'escorted') heading = bearing(g.base.lat, g.base.lng, th.lat, th.lng);
    if (th.status === 'forced-down') heading = bearing(th.lat, th.lng, g.airbase.lat, g.airbase.lng);
    const p = offset(th.lat, th.lng, heading, th.speedKts * KTS_TO_MS * simDt);
    const next = { ...th, ...p, heading };
    const r = rangeM(g, next);

    if ((th.status === 'inbound' || th.status === 'shadowed') && th.kind !== 'decoy' && r < GAME.perimeterM) {
      integrity -= GAME.hit[th.kind === 'drone' ? 'drone' : 'aircraft'];
      stats.hits++;
      add(`${th.name} reached the base`, 'bad');
      return { ...next, status: 'impact' as const, endedAt: g.t };
    }
    if (th.status === 'forced-down' && haversineDistance(next.lat, next.lng, g.airbase.lat, g.airbase.lng) < 2000) {
      return { ...next, status: 'landed' as const, endedAt: g.t };
    }
    if (r > GAME.exitM) return { ...next, status: 'exited' as const, endedAt: g.t };
    return next;
  });

  // Fly sorties
  const rearm = { ...g.rearm };
  const sorties: Sortie[] = [];
  for (const s of g.sorties) {
    const th = threats.find(x => x.id === s.targetId);
    const fix = th ? (isActive(th) ? fixOf(th) : null) : traffic[s.targetId] ?? null;
    const stepped = stepSortie(s, fix, g.airbase, simDt);
    let sortie = stepped.sortie;
    if (stepped.vidNow) {
      if (!th) {
        stats.wasted++;
        add(`${s.callsign}: civilian traffic, sortie wasted`, 'bad', GAME.points.civilianScramble);
        sortie = { ...sortie, status: 'rtb' };
      } else if (th.kind === 'decoy') {
        stats.wasted++;
        add(`${s.callsign}: ${th.name} is an airliner with a radio failure`, 'bad', GAME.points.decoyScramble);
        sortie = { ...sortie, status: 'rtb' };
      } else {
        const km = Math.round(rangeM(g, th) / 1000);
        add(`${s.callsign} intercepted ${th.name} ${km} km out`, 'good', GAME.points.intercept + GAME.points.perKmOut * km);
        threats = threats.map(x => x.id === th.id ? { ...x, status: 'shadowed' as const } : x);
      }
    }
    if (th && !isActive(th) && sortie.status !== 'rtb' && sortie.status !== 'landed') sortie = { ...sortie, status: 'rtb' };
    if (sortie.status === 'landed') {
      rearm[s.callsign] = g.t + GAME.rearmS;
      continue;
    }
    sorties.push(sortie);
  }

  // Jammer recharge
  let jam = g.jam;
  if (jam.charges < GAME.jamCharges) {
    const progress = jam.progress + dt / GAME.jamRechargeS;
    jam = progress >= 1 ? { charges: jam.charges + 1, progress: 0 } : { ...jam, progress };
  }

  // Wave cleared?
  let nextWaveAt = g.nextWaveAt;
  if (g.waves && nextWaveAt === null && queue.length === 0 && !threats.some(th => th.kind !== 'decoy' && isActive(th) && th.status !== 'escorted' && th.status !== 'forced-down')) {
    add(`Wave ${g.wave} cleared`, 'good', GAME.points.waveClear);
    nextWaveAt = g.t + 5;
  }

  // Drop finished threats after a short fade, keep the event list short
  threats = threats.filter(th => isActive(th) || (th.endedAt !== undefined && g.t - th.endedAt < 2));
  const over = integrity <= 0;
  if (over) events.push({ t: g.t, tone: 'bad', text: `Base overrun in wave ${g.wave}` });

  return {
    ...g, queue, threats, sorties, rearm, jam, nextWaveAt,
    bursts: g.bursts.filter(b => g.t - b.t < 1.5),
    integrity: Math.max(0, integrity), score, stats,
    events: [...g.events, ...events].slice(-30),
    over,
  };
}

/** Callsigns of the airbase's alert flights that are on the ground and armed. */
export function readyFlights(g: GameState): string[] {
  const busy = new Set(g.sorties.map(s => s.callsign));
  return Array.from({ length: g.airbase.flights }, (_, i) => `${g.airbase.flightPrefix} ${i + 1}`)
    .filter(c => !busy.has(c) && (g.rearm[c] ?? 0) <= g.t);
}

export type ActionResult = { game: GameState; error?: string };

/** Scramble the next ready flight at a game threat or a live aircraft. */
export function scramble(g: GameState, targetId: string, target: { lat: number; lng: number }): ActionResult {
  const th = g.threats.find(x => x.id === targetId);
  if (th?.kind === 'drone') return { game: g, error: 'Fighters can’t catch a small drone. Use the jammer' };
  if (th && th.status !== 'inbound') return { game: g, error: 'Already handled' };
  if (g.sorties.some(s => s.targetId === targetId)) return { game: g, error: 'A flight is already on it' };
  const [callsign] = readyFlights(g);
  if (!callsign) return { game: g, error: 'No flights ready' };
  const s = launch(g.airbase, callsign, targetId, target);
  const eta = Math.round(etaSeconds(g.airbase, target) / GAME.timeScale);
  return {
    game: { ...g, sorties: [...g.sorties, s], events: [...g.events, { t: g.t, tone: 'info' as const, text: `${callsign} scrambled from ${g.airbase.icao}, intercept in ${eta} s` }].slice(-30) },
  };
}

/** Order an intercepted aircraft: force it down at the fighter base, or escort it out of the area. */
export function order(g: GameState, threatId: string, kind: 'force-down' | 'escort'): ActionResult {
  const th = g.threats.find(x => x.id === threatId);
  if (!th || th.status !== 'shadowed') return { game: g, error: 'Intercept it first' };
  const points = kind === 'force-down' ? GAME.points.forceDown : GAME.points.escort;
  return {
    game: {
      ...g,
      score: g.score + points,
      stats: { ...g.stats, stopped: g.stats.stopped + 1 },
      threats: g.threats.map(x => x.id === threatId ? { ...x, status: kind === 'force-down' ? 'forced-down' as const : 'escorted' as const } : x),
      sorties: g.sorties.map(s => s.targetId === threatId ? { ...s, status: 'escorting' as const, order: kind === 'force-down' ? 'divert' as const : 'escort' as const } : s),
      events: [...g.events, { t: g.t, tone: 'good' as const, points, text: kind === 'force-down' ? `${th.name} forced down at ${g.airbase.icao}` : `${th.name} escorted out` }].slice(-30),
    },
  };
}

/** Fire the base jammer at a drone: every drone within the burst radius goes down. */
export function jam(g: GameState, droneId: string): ActionResult {
  const th = g.threats.find(x => x.id === droneId);
  if (!th || th.kind !== 'drone' || th.status !== 'inbound') return { game: g, error: 'Select a drone' };
  if (g.jam.charges < 1) return { game: g, error: 'Jammer recharging' };
  if (rangeM(g, th) > GAME.jammerRangeM) return { game: g, error: `Out of jammer range (${(GAME.jammerRangeM / 1000).toFixed(0)} km)` };
  const hit = g.threats.filter(x => x.kind === 'drone' && x.status === 'inbound' && haversineDistance(x.lat, x.lng, th.lat, th.lng) <= GAME.jamRadiusM);
  const points = GAME.points.jam * hit.length + (hit.length > 1 ? GAME.points.multiJam * (hit.length - 1) : 0);
  const ids = new Set(hit.map(x => x.id));
  return {
    game: {
      ...g,
      score: g.score + points,
      stats: { ...g.stats, stopped: g.stats.stopped + hit.length },
      jam: { charges: g.jam.charges - 1, progress: g.jam.progress },
      bursts: [...g.bursts, { lat: th.lat, lng: th.lng, t: g.t }],
      threats: g.threats.map(x => ids.has(x.id) ? { ...x, status: 'jammed' as const, endedAt: g.t } : x),
      events: [...g.events, { t: g.t, tone: 'good' as const, points, text: hit.length > 1 ? `Jammer downed ${hit.length} drones` : `Jammer downed ${th.name}` }].slice(-30),
    },
  };
}

/** Seconds until a threat reaches the perimeter at its current heading, or null if it will pass by. */
export function timeToBase(g: GameState, th: Threat): number | null {
  const r = rangeM(g, th);
  const toBase = bearing(th.lat, th.lng, g.base.lat, g.base.lng);
  const off = Math.abs((((th.heading - toBase) % 360) + 540) % 360 - 180);
  const miss = r * Math.sin((off * Math.PI) / 180);
  if (off > 90 || miss > GAME.perimeterM) return null;
  return Math.max(0, (r * Math.cos((off * Math.PI) / 180) - GAME.perimeterM) / (th.speedKts * KTS_TO_MS * GAME.timeScale));
}

export { SORTIE };
