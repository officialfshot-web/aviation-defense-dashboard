import type { Asset, Alert, Geofence } from '@/types/tactical';

export interface PredictedPosition {
  lat: number;
  lng: number;
  altitude?: number;
  timeSeconds: number;
}

export interface PredictedPath {
  assetId: string;
  positions: PredictedPosition[];
}

// San Antonio military/critical zones
export const SAN_ANTONIO_GEOFENCES: Geofence[] = [
  {
    id: 'jbsa-lackland',
    name: 'JBSA-Lackland',
    type: 'circle',
    coordinates: [[-98.6176, 29.3863]],
    radius: 5000, // 5km
    alertOnEntry: true,
    alertOnExit: false,
  },
  {
    id: 'jbsa-randolph',
    name: 'JBSA-Randolph',
    type: 'circle',
    coordinates: [[-98.2789, 29.5296]],
    radius: 4000,
    alertOnEntry: true,
    alertOnExit: false,
  },
  {
    id: 'fort-sam-houston',
    name: 'Fort Sam Houston',
    type: 'circle',
    coordinates: [[-98.4215, 29.4732]],
    radius: 3000,
    alertOnEntry: true,
    alertOnExit: false,
  },
  {
    id: 'camp-bullis',
    name: 'Camp Bullis',
    type: 'circle',
    coordinates: [[-98.5897, 29.6402]],
    radius: 4000,
    alertOnEntry: true,
    alertOnExit: false,
  },
  {
    id: 'san-antonio-downtown',
    name: 'Downtown San Antonio',
    type: 'circle',
    coordinates: [[-98.4936, 29.4241]],
    radius: 2500,
    alertOnEntry: true,
    alertOnExit: false,
  },
];

// Predict future positions based on current heading and speed
export function predictPath(asset: Asset, seconds: number = 300, interval: number = 30): PredictedPosition[] {
  const positions: PredictedPosition[] = [];
  const headingRad = ((asset.heading || 0) * Math.PI) / 180;
  const speedKnots = asset.speed || 0;
  const speedMps = speedKnots * 0.514444; // knots to m/s

  // Approximate degrees per meter at the asset's current latitude
  const latPerMeter = 1 / 110574;
  const lngPerMeter = 1 / (111320 * Math.cos((asset.position.lat * Math.PI) / 180));

  for (let t = interval; t <= seconds; t += interval) {
    const distanceM = speedMps * t;
    const deltaLat = distanceM * Math.cos(headingRad) * latPerMeter;
    const deltaLng = distanceM * Math.sin(headingRad) * lngPerMeter;

    positions.push({
      lat: asset.position.lat + deltaLat,
      lng: asset.position.lng + deltaLng,
      altitude: asset.position.altitude,
      timeSeconds: t,
    });
  }

  return positions;
}

// Haversine distance in meters between two lat/lng points
export function haversineDistance(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000; // Earth radius in meters
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/** Meters from a point to a circular zone's boundary; 0 when inside. */
export function distanceToZone(lat: number, lng: number, zone: Geofence): number {
  const [cLng, cLat] = zone.coordinates[0];
  return Math.max(0, haversineDistance(lat, lng, cLat, cLng) - (zone.radius || 0));
}

const isBasePerimeter = (zone: Geofence) => zone.id.startsWith('base-inner-');
const isRestrictedRing = (zone: Geofence) => zone.id.startsWith('base-outer-');

/** The wide restricted ring warns; the perimeter, or a drone over a named facility, is critical. */
const isCriticalZone = (zone: Geofence, isDrone: boolean) => isBasePerimeter(zone) || (isDrone && !isRestrictedRing(zone));

/**
 * Exact seconds until the straight-line track crosses into the zone circle, or null within the window.
 * Closest-point-of-approach maths in a local flat frame: solve |p + v·t| = R for the first t.
 */
export function timeToEntry(asset: Asset, zone: Geofence, seconds = 300): number | null {
  const [cLng, cLat] = zone.coordinates[0];
  const r = zone.radius || 0;
  const px = (asset.position.lng - cLng) * 111320 * Math.cos((cLat * Math.PI) / 180);
  const py = (asset.position.lat - cLat) * 110574;
  const speedMps = (asset.speed || 0) * 0.514444;
  const h = ((asset.heading || 0) * Math.PI) / 180;
  const vx = speedMps * Math.sin(h), vy = speedMps * Math.cos(h);
  const c = px * px + py * py - r * r;
  if (c <= 0) return 0; // already inside
  const a = vx * vx + vy * vy, b = px * vx + py * vy; // b < 0 means closing
  const disc = b * b - a * c; // < 0: closest approach stays outside the zone
  if (a === 0 || b >= 0 || disc < 0) return null;
  const t = (-b - Math.sqrt(disc)) / a;
  return t <= seconds ? t : null;
}

/**
 * Alerts only for tracks of interest: non-cooperative traffic, Remote ID drones and emergency squawks.
 * Messages carry no changing numbers, so the same situation keeps the same alert instead of a new one each poll.
 */
export function generateAlerts(assets: Asset[], geofences: Geofence[] = []): Alert[] {
  const alerts: Alert[] = [];
  const now = Date.now();
  const push = (a: Omit<Alert, 'id' | 'timestamp' | 'acknowledged' | 'type'>) =>
    alerts.push({ ...a, id: `${a.relatedAssetId}-${a.relatedGeofenceId ?? 'sq'}-${a.severity}-${now}`, type: 'threat', timestamp: now, acknowledged: false });

  for (const asset of assets) {
    const m = asset.metadata ?? {};
    if (m.emergency) {
      push({ severity: 'critical', message: `${asset.name} squawking ${m.squawk} (${m.emergency})`, relatedAssetId: asset.id });
    }
    if (m.cooperative || m.onGround) continue;

    const isDrone = m.source === 'Remote ID';
    for (const zone of geofences) {
      if (distanceToZone(asset.position.lat, asset.position.lng, zone) === 0) {
        push({
          severity: isCriticalZone(zone, isDrone) ? 'critical' : 'warning',
          message: `${asset.name} inside ${zone.name}`,
          relatedAssetId: asset.id,
          relatedGeofenceId: zone.id,
        });
        continue;
      }
      const eta = timeToEntry(asset, zone);
      if (eta !== null) {
        push({
          severity: eta <= 60 && isCriticalZone(zone, isDrone) ? 'critical' : 'warning',
          message: `${asset.name} projected to enter ${zone.name} within ${eta <= 60 ? '1' : '5'} min`,
          relatedAssetId: asset.id,
          relatedGeofenceId: zone.id,
        });
      }
    }
  }
  return alerts;
}

