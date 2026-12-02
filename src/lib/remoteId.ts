import type { Asset } from '@/types/tactical';

/**
 * One FAA Remote ID (14 CFR Part 89 / ASTM F3411) broadcast, already decoded.
 * Receivers (e.g. an ESP32 sniffing Bluetooth/Wi-Fi beacons) POST these to /api/remote-id.
 */
export interface RemoteIdMessage {
  uasId: string;          // serial number or session ID
  operatorId?: string;    // FAA operator registration, when broadcast
  lat: number;
  lng: number;
  altitudeM: number;      // geodetic altitude
  speedMps: number;
  heading: number;        // degrees true
  operatorLat?: number;   // control station / takeoff location
  operatorLng?: number;
  timestamp: number;      // ms since epoch
}

const isNum = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** Validates untrusted input from a receiver. Returns null when the message is unusable. */
export function parseRemoteId(input: unknown): RemoteIdMessage | null {
  if (!input || typeof input !== 'object') return null;
  const m = input as Record<string, unknown>;
  if (typeof m.uasId !== 'string' || !/^[\w-]{1,40}$/.test(m.uasId)) return null;
  if (!isNum(m.lat, -90, 90) || !isNum(m.lng, -180, 180)) return null;
  if (!isNum(m.altitudeM, -500, 10000) || !isNum(m.speedMps, 0, 150) || !isNum(m.heading, 0, 360)) return null;
  const hasOperator = isNum(m.operatorLat, -90, 90) && isNum(m.operatorLng, -180, 180);
  return {
    uasId: m.uasId,
    operatorId: typeof m.operatorId === 'string' && /^[\w-]{1,40}$/.test(m.operatorId) ? m.operatorId : undefined,
    lat: m.lat,
    lng: m.lng,
    altitudeM: m.altitudeM,
    speedMps: m.speedMps,
    heading: m.heading,
    operatorLat: hasOperator ? (m.operatorLat as number) : undefined,
    operatorLng: hasOperator ? (m.operatorLng as number) : undefined,
    timestamp: isNum(m.timestamp, 0, 8.64e15) ? m.timestamp : Date.now(),
  };
}

export function remoteIdToAsset(msg: RemoteIdMessage): Asset {
  return {
    id: `RID-${msg.uasId}`,
    name: `UAS ${msg.uasId.slice(-6)}`,
    type: 'unknown',
    category: 'air',
    position: { lat: msg.lat, lng: msg.lng, altitude: msg.altitudeM },
    heading: msg.heading,
    speed: msg.speedMps / 0.514444,
    status: 'active',
    lastUpdate: msg.timestamp,
    metadata: {
      source: 'Remote ID',
      cooperative: false,
      classification: 'uas',
      operatorId: msg.operatorId,
      operatorPosition: msg.operatorLat !== undefined && msg.operatorLng !== undefined
        ? { lat: msg.operatorLat, lng: msg.operatorLng }
        : undefined,
      onGround: false,
    },
  };
}

export async function fetchRemoteId(): Promise<RemoteIdMessage[]> {
  try {
    const res = await fetch('/api/remote-id');
    return res.ok ? await res.json() : [];
  } catch {
    return [];
  }
}
