import type { AdsbAircraft } from './realtime';
import type { RemoteIdMessage } from './remoteId';
import recording from '@/data/scenario-san-antonio.json';
import { offset, bearing } from './geo';
import { haversineDistance } from './threatIntel';

export { offset } from './geo';

/**
 * Deterministic 3-minute drill: a real ADS-B snapshot over San Antonio, dead-reckoned forward,
 * plus two scripted intruders.
 *  - A light aircraft squawking VFR 1200 with no flight plan, inbound from the northwest.
 *    Alert fighters can intercept it, then escort it out or divert it to land.
 *  - A Remote ID quadcopter inbound from the south-southeast. Fighters cannot intercept it;
 *    sending the broadcast pilot location to police grounds it.
 * Orders change the scripted tracks, so the scenario is a pure function of time and orders:
 * the same choices at the same times replay identically.
 */
export const SCENARIO_LENGTH_S = 180;
export const SCENARIO_BASE = recording.base;

export type ScenarioOrder = { kind: 'escort' | 'divert' | 'police'; at: number };
export type ScenarioOrders = Record<string, ScenarioOrder>;

export const DRONE = {
  uasId: '1581F5FJD239C00DEMO',
  operatorId: 'FA3-DEMO-0001',
  appearsAt: 15,          // seconds into the scenario
  startDistanceM: 7000,   // from base center; perimeter is 5 km
  bearingFromBase: 150,   // starts south-southeast, clear of the named facilities
  speedMps: 20,           // ~39 kn, typical quadcopter cruise
  altitudeM: 90,
  policeResponseS: 40,    // from notification to the pilot landing the drone
};
export const DRONE_TRACK_ID = `RID-${DRONE.uasId}`;

export const INTRUDER = {
  hex: 'a9f3c2',
  registration: 'N7834Q',
  type: 'C182',
  appearsAt: 5,
  startDistanceM: 26000,
  bearingFromBase: 315,   // starts northwest
  speedKts: 150,
  altitudeFt: 2500,
  divertField: { name: 'Boerne Stage Airfield', lat: 29.7233, lng: -98.6946 },
};
export const INTRUDER_TRACK_ID = INTRUDER.hex.toUpperCase();

const KTS_TO_MS = 0.514444;
const clampT = (t: number) => Math.min(SCENARIO_LENGTH_S, Math.max(0, t));

function intruderAt(s: number, orders: ScenarioOrders): AdsbAircraft | null {
  if (s < INTRUDER.appearsAt) return null;
  const v = INTRUDER.speedKts * KTS_TO_MS;
  const start = offset(SCENARIO_BASE.lat, SCENARIO_BASE.lng, INTRUDER.bearingFromBase, INTRUDER.startDistanceM);
  const inbound = (INTRUDER.bearingFromBase + 180) % 360;
  const along = (t: number) => offset(start.lat, start.lng, inbound, v * (t - INTRUDER.appearsAt));

  let p = along(s);
  let track = inbound;
  const order = orders[INTRUDER_TRACK_ID];
  if (order && order.kind !== 'police' && s > order.at) {
    const p0 = along(Math.max(order.at, INTRUDER.appearsAt));
    const field = INTRUDER.divertField;
    track = order.kind === 'escort'
      ? bearing(SCENARIO_BASE.lat, SCENARIO_BASE.lng, p0.lat, p0.lng) // straight away from the base
      : bearing(p0.lat, p0.lng, field.lat, field.lng);
    const flown = v * (s - order.at);
    if (order.kind === 'divert' && flown >= haversineDistance(p0.lat, p0.lng, field.lat, field.lng)) return null; // landed
    p = offset(p0.lat, p0.lng, track, flown);
  }
  return {
    hex: INTRUDER.hex, flight: null, r: INTRUDER.registration, t: INTRUDER.type,
    alt_baro: INTRUDER.altitudeFt, alt_geom: null, gs: INTRUDER.speedKts, track, baro_rate: 0,
    squawk: '1200', category: 'A1', lat: p.lat, lon: p.lng,
  };
}

export function scenarioAircraftAt(t: number, orders: ScenarioOrders = {}): AdsbAircraft[] {
  const s = clampT(t);
  const recorded = (recording.ac as unknown as AdsbAircraft[]).map(a => {
    if (a.lat === null || a.lon === null || !a.gs || a.track === null || a.alt_baro === 'ground') return a;
    const p = offset(a.lat, a.lon, a.track, a.gs * KTS_TO_MS * s);
    return { ...a, lat: p.lat, lon: p.lng };
  });
  const intruder = intruderAt(s, orders);
  return intruder ? [...recorded, intruder] : recorded;
}

export function scenarioRemoteIdAt(t: number, startMs: number, orders: ScenarioOrders = {}): RemoteIdMessage[] {
  const s = clampT(t);
  if (s < DRONE.appearsAt) return [];
  const police = orders[DRONE_TRACK_ID];
  if (police?.kind === 'police' && s >= police.at + DRONE.policeResponseS) return []; // pilot located, drone landed
  const start = offset(SCENARIO_BASE.lat, SCENARIO_BASE.lng, DRONE.bearingFromBase, DRONE.startDistanceM);
  const operator = offset(SCENARIO_BASE.lat, SCENARIO_BASE.lng, DRONE.bearingFromBase, DRONE.startDistanceM + 300);
  const inbound = (DRONE.bearingFromBase + 180) % 360;
  const p = offset(start.lat, start.lng, inbound, DRONE.speedMps * (s - DRONE.appearsAt));
  return [{
    uasId: DRONE.uasId,
    operatorId: DRONE.operatorId,
    lat: p.lat,
    lng: p.lng,
    altitudeM: DRONE.altitudeM,
    speedMps: DRONE.speedMps,
    heading: inbound,
    operatorLat: operator.lat,
    operatorLng: operator.lng,
    timestamp: startMs + s * 1000,
  }];
}
