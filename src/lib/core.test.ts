import { describe, it, expect } from 'vitest';
import type { Asset, Geofence } from '@/types/tactical';
import { aircraftToAssets, isCooperative, guessCountryFromRegistration, AdsbAircraft } from './realtime';
import { computeThreatScore } from './threatScoring';
import { generateAlerts, distanceToZone, haversineDistance, timeToEntry } from './threatIntel';
import { classifyAircraftByMetadata } from './classifier';
import { alertStats } from './alertManager';
import { parseRemoteId, remoteIdToAsset } from './remoteId';
import { scenarioAircraftAt, scenarioRemoteIdAt, SCENARIO_BASE, SCENARIO_LENGTH_S, offset } from './scenario';
import { assetToCot, cotType } from './cot';

const BASE = { lat: 29.4241, lng: -98.4936 };
const perimeter: Geofence = {
  id: 'base-inner-test', name: 'Base perimeter', type: 'circle',
  coordinates: [[BASE.lng, BASE.lat]], radius: 5000, alertOnEntry: true, alertOnExit: false,
};

function adsb(overrides: Partial<AdsbAircraft>): AdsbAircraft {
  return {
    hex: 'a1b2c3', flight: 'SWA1234 ', r: 'N123SW', t: 'B738', alt_baro: 3000, alt_geom: null,
    gs: 250, track: 90, baro_rate: 0, squawk: '4521', category: 'A3', lat: BASE.lat, lon: BASE.lng, ...overrides,
  };
}

describe('cooperative traffic', () => {
  it('needs a callsign and an ATC-assigned squawk', () => {
    expect(isCooperative('SWA1234', '4521')).toBe(true);
    expect(isCooperative('', '4521')).toBe(false);
    expect(isCooperative('N123AB', '1200')).toBe(false); // VFR, not talking to ATC
    expect(isCooperative('SWA1234', undefined)).toBe(false);
  });

  it('never treats an emergency squawk as cooperative', () => {
    const [a] = aircraftToAssets([adsb({ squawk: '7700' })]);
    expect(a.metadata?.cooperative).toBe(false);
    expect(a.metadata?.emergency).toBe('general emergency');
  });

  it('caps the threat score of cooperative traffic over the base at low', () => {
    const [a] = aircraftToAssets([adsb({ alt_baro: 400, gs: 50 })]);
    const score = computeThreatScore(a, [perimeter]);
    expect(score.level).toBe('low');
    expect(score.primaryFactor).toMatch(/cooperative/);
  });
});

describe('registration country', () => {
  it('reads US marks without a hyphen', () => {
    expect(guessCountryFromRegistration('N12345')).toBe('United States');
    expect(guessCountryFromRegistration('VH-ABC')).toBe('Australia');
    expect(guessCountryFromRegistration('C-GABC')).toBe('Canada');
    expect(guessCountryFromRegistration(null)).toBe('Unknown');
  });
});

describe('zones', () => {
  it('measures to the boundary, not the center', () => {
    const p = offset(BASE.lat, BASE.lng, 0, 6000);
    expect(distanceToZone(p.lat, p.lng, perimeter)).toBeGreaterThan(950);
    expect(distanceToZone(p.lat, p.lng, perimeter)).toBeLessThan(1050);
    expect(distanceToZone(BASE.lat, BASE.lng, perimeter)).toBe(0);
  });
});

describe('alerts', () => {
  it('ignores cooperative traffic inside a zone', () => {
    const assets = aircraftToAssets([adsb({})]);
    expect(generateAlerts(assets, [perimeter])).toHaveLength(0);
  });

  it('raises a critical alert for a drone inside the perimeter', () => {
    const drone = remoteIdToAsset({ uasId: 'X1', lat: BASE.lat, lng: BASE.lng, altitudeM: 80, speedMps: 10, heading: 0, timestamp: 0 });
    const alerts = generateAlerts([drone], [perimeter]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].severity).toBe('critical');
  });

  it('always alerts on an emergency squawk', () => {
    const assets = aircraftToAssets([adsb({ squawk: '7500', lat: 40, lon: -100 })]);
    const alerts = generateAlerts(assets, [perimeter]);
    expect(alerts.map(a => a.message)).toContain('SWA1234 squawking 7500 (hijack)');
  });

  it('escalates the scenario drone from warning to critical as it nears the perimeter', () => {
    const zones = [perimeter, { ...perimeter, id: 'base-outer-test', name: 'Restricted airspace', radius: 15000 }];
    const at = (t: number) => generateAlerts(scenarioRemoteIdAt(t, 0).map(remoteIdToAsset), zones);
    expect(at(20).every(a => a.severity === 'warning')).toBe(true);
    expect(at(80).some(a => a.severity === 'critical' && /projected to enter Base perimeter/.test(a.message))).toBe(true);
    expect(at(170).some(a => a.severity === 'critical' && a.message.endsWith('inside Base perimeter'))).toBe(true);
  });

  it('keeps the same message across polls so a situation stays one alert', () => {
    const drone = (lat: number) => remoteIdToAsset({ uasId: 'X1', lat, lng: BASE.lng, altitudeM: 80, speedMps: 10, heading: 0, timestamp: 0 });
    const a = generateAlerts([drone(BASE.lat)], [perimeter]);
    const b = generateAlerts([drone(BASE.lat + 0.001)], [perimeter]);
    expect(a[0].message).toBe(b[0].message);
  });
});

describe('Remote ID input', () => {
  it('rejects malformed or out-of-range messages', () => {
    expect(parseRemoteId(null)).toBeNull();
    expect(parseRemoteId({ uasId: '<script>', lat: 0, lng: 0, altitudeM: 0, speedMps: 0, heading: 0 })).toBeNull();
    expect(parseRemoteId({ uasId: 'A1', lat: 91, lng: 0, altitudeM: 0, speedMps: 0, heading: 0 })).toBeNull();
    expect(parseRemoteId({ uasId: 'A1', lat: 0, lng: 0, altitudeM: 0, speedMps: 400, heading: 0 })).toBeNull();
  });

  it('keeps the operator position only when both coordinates are valid', () => {
    const ok = parseRemoteId({ uasId: 'A1', lat: 1, lng: 2, altitudeM: 50, speedMps: 5, heading: 90, operatorLat: 1.1, operatorLng: 2.1 });
    expect(ok?.operatorLat).toBe(1.1);
    const half = parseRemoteId({ uasId: 'A1', lat: 1, lng: 2, altitudeM: 50, speedMps: 5, heading: 90, operatorLat: 1.1 });
    expect(half?.operatorLat).toBeUndefined();
  });
});

describe('scenario', () => {
  it('is deterministic', () => {
    expect(scenarioAircraftAt(42)).toEqual(scenarioAircraftAt(42));
    expect(scenarioRemoteIdAt(90, 0)).toEqual(scenarioRemoteIdAt(90, 0));
  });

  it('has no drone at the start and a drone inside the perimeter by the end', () => {
    expect(scenarioRemoteIdAt(0, 0)).toHaveLength(0);
    const [end] = scenarioRemoteIdAt(SCENARIO_LENGTH_S, 0);
    expect(haversineDistance(end.lat, end.lng, SCENARIO_BASE.lat, SCENARIO_BASE.lng)).toBeLessThan(5000);
  });

  it('starts with a quiet sky: at most a few tracks of interest', () => {
    const assets = aircraftToAssets(scenarioAircraftAt(0));
    expect(assets.length).toBeGreaterThan(10);
    expect(assets.filter(a => !a.metadata?.cooperative && !a.metadata?.onGround).length).toBeLessThanOrEqual(5);
  });
});

describe('Cursor-on-Target', () => {
  const drone: Asset = remoteIdToAsset({ uasId: 'A1', lat: 29.5, lng: -98.4, altitudeM: 90, speedMps: 20, heading: 225, timestamp: 0 });

  it('types a Remote ID track as an unknown UAV', () => {
    expect(cotType(drone)).toBe('a-u-A-M-F-Q');
  });

  it('writes a valid event with position, track and escaped text', () => {
    const xml = assetToCot({ ...drone, name: 'A&B <x>' }, Date.UTC(2026, 0, 1), 60);
    expect(xml).toContain('type="a-u-A-M-F-Q"');
    expect(xml).toContain('time="2026-01-01T00:00:00.000Z"');
    expect(xml).toContain('stale="2026-01-01T00:01:00.000Z"');
    expect(xml).toContain('lat="29.500000" lon="-98.400000" hae="90"');
    expect(xml).toContain('speed="20.0"');
    expect(xml).toContain('callsign="A&amp;B &lt;x&gt;"');
  });
});

describe('classifier (whole-word regex)', () => {
  it('reads ICAO type codes and names without false hits', () => {
    expect(classifyAircraftByMetadata('T38', null, null)).toBe('military');
    expect(classifyAircraftByMetadata('C-130J-30 Hercules', null, null)).toBe('military');
    expect(classifyAircraftByMetadata('C172', null, null)).toBe('general_aviation');
    expect(classifyAircraftByMetadata('R22', null, null)).toBe('helicopter');
    expect(classifyAircraftByMetadata('B738', null, 'SWA1234')).toBe('commercial');
    expect(classifyAircraftByMetadata('B738', null, null)).toBe('commercial');
    expect(classifyAircraftByMetadata('C208', 'FedEx', null)).toBe('cargo');
    expect(classifyAircraftByMetadata(null, 'Graf Aircraft Leasing', null)).toBe('unknown');
    expect(classifyAircraftByMetadata(null, 'Fairview Dairy LLC', null)).toBe('unknown');
  });
});

describe('timeToEntry (exact closest-approach maths)', () => {
  const at = (lat: number, lng: number, heading: number, speed: number) =>
    ({ id: 'x', name: 'x', position: { lat, lng }, heading, speed } as Asset);
  it('gives the exact crossing time, not a 30 s step', () => {
    // 10 km north, flying south at 100 m/s: boundary is 5 km away -> 50 s
    const t = timeToEntry(at(offset(BASE.lat, BASE.lng, 0, 10000).lat, BASE.lng, 180, 100 / 0.514444), perimeter)!;
    expect(t).toBeGreaterThan(48);
    expect(t).toBeLessThan(52);
  });
  it('catches a fast track that clips the zone between samples', () => {
    const small: Geofence = { ...perimeter, radius: 500 };
    // passes 300 m from centre at 300 m/s, inside the circle for ~2.7 s
    const north = offset(BASE.lat, BASE.lng, 0, 300);
    const start = offset(north.lat, north.lng, 90, 6000);
    expect(timeToEntry(at(start.lat, start.lng, 270, 300 / 0.514444), small)).not.toBeNull();
  });
  it('is null when moving away or missing the zone', () => {
    expect(timeToEntry(at(offset(BASE.lat, BASE.lng, 0, 10000).lat, BASE.lng, 0, 100), perimeter)).toBeNull();
  });
});

describe('alertStats', () => {
  it('scores precision from operator labels', () => {
    const t = '2026-01-01T00:00:00Z';
    const s = alertStats([
      { severity: 'critical', ackReason: 'Escalated', timestamp: t, acknowledgedAt: '2026-01-01T00:00:20Z' },
      { severity: 'warning', ackReason: 'False alarm', timestamp: t, acknowledgedAt: '2026-01-01T00:00:40Z' },
      { severity: 'warning', ackReason: 'Investigating', timestamp: t, acknowledgedAt: null },
      { severity: 'warning', ackReason: null, timestamp: t, acknowledgedAt: null },
    ]);
    expect(s.labelled).toBe(2);
    expect(s.precision).toBe(0.5);
    expect(s.bySeverity.critical.precision).toBe(1);
    expect(s.medianSecondsToAck).toBe(40);
  });
});
