import { haversineDistance } from './threatIntel';
import { offset, bearing } from './geo';

/**
 * Simulated alert fighters. The bases are real; the jets, their launch timing and their
 * flight are simulated, because no public feed exposes alert aircraft.
 */
export interface Airbase {
  id: string;
  name: string;
  icao: string;
  lat: number;
  lng: number;
  unit?: string;
  flightPrefix: string;
  flights: number;        // two-ship flights on alert
}

export const AIRBASES: Airbase[] = [
  { id: 'KSKF', name: 'Kelly Field (JBSA-Lackland)', icao: 'KSKF', lat: 29.3842, lng: -98.5811, unit: '149th Fighter Wing · F-16', flightPrefix: 'LONESTAR', flights: 2 },
  { id: 'KFAT', name: 'Fresno ANGB', icao: 'KFAT', lat: 36.7762, lng: -119.7181, unit: '144th Fighter Wing · F-15', flightPrefix: 'GRIZZLY', flights: 2 },
  { id: 'KLFI', name: 'JB Langley-Eustis', icao: 'KLFI', lat: 37.0829, lng: -76.3605, unit: '1st Fighter Wing · F-22', flightPrefix: 'RAPTOR', flights: 2 },
  { id: 'ETAD', name: 'Spangdahlem AB', icao: 'ETAD', lat: 49.9727, lng: 6.6925, unit: '52nd Fighter Wing · F-16', flightPrefix: 'SABER', flights: 2 },
  { id: 'RJAH', name: 'Hyakuri AB', icao: 'RJAH', lat: 36.1812, lng: 140.4147, flightPrefix: 'EAGLE', flights: 2 },
  { id: 'KHST', name: 'Homestead ARB', icao: 'KHST', lat: 25.4886, lng: -80.3836, unit: '482nd Fighter Wing · F-16', flightPrefix: 'FALCON', flights: 2 },
];

export const SORTIE = {
  launchDelayS: 8,        // compressed from real alert response times so a demo stays watchable
  speedKts: 900,          // subsonic dash
  vidRangeM: 1500,        // close enough to read markings
  trailM: 800,            // shadow position behind the target
  maxAirborneS: 900,
  alertRangeKm: 600,      // farther than this, use a simulated pad at the operating base
};

const KTS_TO_MS = 0.514444;

export type SortieStatus = 'launching' | 'outbound' | 'on-station' | 'escorting' | 'rtb' | 'landed';

export interface Sortie {
  id: string;
  callsign: string;
  baseId: string;
  lat: number;
  lng: number;
  heading: number;
  status: SortieStatus;
  targetId: string;
  elapsedS: number;
  vid: boolean;
  order?: 'escort' | 'divert';
}

export interface TargetFix {
  lat: number;
  lng: number;
  heading: number;
  speedKts: number;
}

/** Alert bases for an operating location, nearest first. Falls back to a simulated pad on site. */
export function basesFor(op: { lat: number; lng: number }): Airbase[] {
  const near = AIRBASES
    .map(b => ({ b, d: haversineDistance(op.lat, op.lng, b.lat, b.lng) }))
    .filter(x => x.d <= SORTIE.alertRangeKm * 1000)
    .sort((a, b) => a.d - b.d)
    .map(x => x.b);
  return near.length ? near : [{ id: 'PAD', name: 'Base alert pad', icao: '—', lat: op.lat, lng: op.lng, flightPrefix: 'VIPER', flights: 2 }];
}

/** The nearest base with a flight still on alert, and that flight's callsign. */
export function nextFlight(bases: Airbase[], sorties: Sortie[]): { base: Airbase; callsign: string } | null {
  for (const base of bases) {
    const busy = new Set(sorties.filter(s => s.baseId === base.id && s.status !== 'landed').map(s => s.callsign));
    for (let n = 1; n <= base.flights; n++) {
      const callsign = `${base.flightPrefix} ${n}`;
      if (!busy.has(callsign)) return { base, callsign };
    }
  }
  return null;
}

export function launch(base: Airbase, callsign: string, targetId: string, target: { lat: number; lng: number }): Sortie {
  return {
    id: `${base.id}-${callsign}-${targetId}`,
    callsign,
    baseId: base.id,
    lat: base.lat,
    lng: base.lng,
    heading: bearing(base.lat, base.lng, target.lat, target.lng),
    status: 'launching',
    targetId,
    elapsedS: 0,
    vid: false,
  };
}

/** Seconds until visual ID: remaining launch delay plus straight-line flight time. */
export function etaSeconds(from: { lat: number; lng: number; status?: SortieStatus; elapsedS?: number }, target: { lat: number; lng: number }): number {
  const dist = Math.max(0, haversineDistance(from.lat, from.lng, target.lat, target.lng) - SORTIE.vidRangeM);
  const launchLeft = from.status === 'launching' || from.status === undefined ? SORTIE.launchDelayS - (from.elapsedS ?? 0) : 0;
  return Math.max(0, launchLeft) + dist / (SORTIE.speedKts * KTS_TO_MS);
}

/** Dead-reckon a track forward from its last report, capped so a stale track does not run away. */
export function fixAt(a: { position: { lat: number; lng: number }; heading: number; speed: number; lastUpdate: number }, now: number): TargetFix {
  const s = Math.min(15, Math.max(0, (now - a.lastUpdate) / 1000));
  const p = offset(a.position.lat, a.position.lng, a.heading, a.speed * KTS_TO_MS * s);
  return { lat: p.lat, lng: p.lng, heading: a.heading, speedKts: a.speed };
}

/**
 * Advance one sortie by dt seconds. Target null means the track was lost.
 * Returns whether this step produced the visual identification.
 */
export function stepSortie(s: Sortie, target: TargetFix | null, base: Airbase, dt: number): { sortie: Sortie; vidNow: boolean } {
  if (s.status === 'landed') return { sortie: s, vidNow: false };
  const elapsedS = s.elapsedS + dt;
  const stepM = SORTIE.speedKts * KTS_TO_MS * dt;

  if (s.status === 'launching') {
    return { sortie: { ...s, elapsedS, status: elapsedS >= SORTIE.launchDelayS ? 'outbound' : 'launching' }, vidNow: false };
  }

  const mustReturn = s.status === 'rtb' || !target || elapsedS > SORTIE.maxAirborneS;
  if (mustReturn) {
    const d = haversineDistance(s.lat, s.lng, base.lat, base.lng);
    if (d <= stepM) return { sortie: { ...s, elapsedS, lat: base.lat, lng: base.lng, status: 'landed' }, vidNow: false };
    const h = bearing(s.lat, s.lng, base.lat, base.lng);
    const p = offset(s.lat, s.lng, h, stepM);
    return { sortie: { ...s, ...p, elapsedS, heading: h, status: 'rtb' }, vidNow: false };
  }

  if (s.status === 'outbound') {
    const d = haversineDistance(s.lat, s.lng, target.lat, target.lng);
    const h = bearing(s.lat, s.lng, target.lat, target.lng);
    if (d - stepM <= SORTIE.vidRangeM) {
      const p = offset(target.lat, target.lng, (target.heading + 180) % 360, SORTIE.trailM);
      return { sortie: { ...s, ...p, elapsedS, heading: target.heading, status: 'on-station', vid: true }, vidNow: true };
    }
    return { sortie: { ...s, ...offset(s.lat, s.lng, h, stepM), elapsedS, heading: h }, vidNow: false };
  }

  // on-station or escorting: shadow the target from behind
  const p = offset(target.lat, target.lng, (target.heading + 180) % 360, SORTIE.trailM);
  return { sortie: { ...s, ...p, elapsedS, heading: target.heading }, vidNow: false };
}
