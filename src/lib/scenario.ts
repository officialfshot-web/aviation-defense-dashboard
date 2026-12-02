import type { AdsbAircraft } from './realtime';
import type { RemoteIdMessage } from './remoteId';
import recording from '@/data/scenario-san-antonio.json';

/**
 * Deterministic 3-minute demo: a real ADS-B snapshot over San Antonio, dead-reckoned forward,
 * plus one scripted Remote ID drone flying from the northeast into the base perimeter.
 * Same input time, same output, so the demo plays identically every run with no network.
 */
export const SCENARIO_LENGTH_S = 180;
export const SCENARIO_BASE = recording.base;

const DRONE = {
  uasId: '1581F5FJD239C00DEMO',
  operatorId: 'FA3-DEMO-0001',
  appearsAt: 15,          // seconds into the scenario
  startDistanceM: 7000,   // from base center; perimeter is 5 km
  bearingFromBase: 150,   // starts south-southeast, clear of the named facilities
  speedMps: 20,           // ~39 kn, typical quadcopter cruise
  altitudeM: 90,
};

const EARTH_R = 6371000;

/** Point at distanceM along bearingDeg from (lat, lng). */
export function offset(lat: number, lng: number, bearingDeg: number, distanceM: number) {
  const δ = distanceM / EARTH_R;
  const θ = (bearingDeg * Math.PI) / 180;
  const φ1 = (lat * Math.PI) / 180;
  const λ1 = (lng * Math.PI) / 180;
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: (φ2 * 180) / Math.PI, lng: (λ2 * 180) / Math.PI };
}

const clampT = (t: number) => Math.min(SCENARIO_LENGTH_S, Math.max(0, t));

export function scenarioAircraftAt(t: number): AdsbAircraft[] {
  const s = clampT(t);
  return (recording.ac as unknown as AdsbAircraft[]).map(a => {
    if (a.lat === null || a.lon === null || !a.gs || a.track === null || a.alt_baro === 'ground') return a;
    const p = offset(a.lat, a.lon, a.track, a.gs * 0.514444 * s);
    return { ...a, lat: p.lat, lon: p.lng };
  });
}

export function scenarioRemoteIdAt(t: number, startMs: number): RemoteIdMessage[] {
  const s = clampT(t);
  if (s < DRONE.appearsAt) return [];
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
