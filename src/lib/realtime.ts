import { Asset } from '@/types/tactical';
import { classifyAircraftByMetadata } from './classifier';
import { findNearestAirport, getLandingStatus } from './airports';

// ADSB.lol aircraft format
export interface AdsbAircraft {
  hex: string;               // ICAO 24-bit address
  flight: string | null;     // callsign (with trailing spaces)
  r: string | null;          // registration
  t: string | null;          // aircraft type ICAO code
  alt_baro: number | string | null; // barometric altitude (ft), or "ground"
  alt_geom: number | null;   // geometric altitude (ft)
  gs: number | null;         // ground speed (knots)
  track: number | null;      // true track (degrees)
  baro_rate: number | null;  // barometric vertical rate (ft/min)
  squawk: string | null;
  category: string | null;   // ADS-B emitter category
  lat: number | null;
  lon: number | null;
}

export async function fetchRealAircraft(
  base: { lat: number; lng: number; radiusKm: number }
): Promise<AdsbAircraft[]> {
  try {
    const params = new URLSearchParams({
      lat: base.lat.toString(),
      lon: base.lng.toString(),
      dist: base.radiusKm.toString(),
    });
    const response = await fetch(`/api/aircraft?${params.toString()}`);
    const data = await response.json();
    return Array.isArray(data.ac) ? (data.ac as AdsbAircraft[]) : [];
  } catch (error) {
    console.error('Failed to fetch aircraft:', error);
    return [];
  }
}

function ftToM(ft: number | string | null): number {
  return typeof ft === 'number' ? ft * 0.3048 : 0;
}

const EMERGENCY_SQUAWKS: Record<string, NonNullable<NonNullable<Asset['metadata']>['emergency']>> = {
  '7500': 'hijack',
  '7600': 'radio failure',
  '7700': 'general emergency',
};

/**
 * Cooperative = broadcasting a callsign and a discrete squawk that ATC assigned.
 * 1200 is the US VFR code (not talking to ATC), and emergency codes always stay of interest.
 */
export function isCooperative(callsign: string | null | undefined, squawk: string | null | undefined): boolean {
  if (!callsign?.trim() || !squawk) return false;
  return squawk !== '1200' && !(squawk in EMERGENCY_SQUAWKS);
}

export function emergencyFromSquawk(squawk: string | null | undefined) {
  return squawk ? EMERGENCY_SQUAWKS[squawk] : undefined;
}

export function aircraftToAssets(aircraft: AdsbAircraft[]): Asset[] {
  return aircraft
    .filter(a => a.lat !== null && a.lon !== null)
    .map(a => {
      const altitudeM = a.alt_baro === 'ground' ? 0 : ftToM(a.alt_baro ?? a.alt_geom);
      const speedKnots = a.gs || 0;
      const verticalRateFpm = a.baro_rate || 0;
      const onGround = a.alt_baro === 'ground' || (altitudeM < 50 && speedKnots < 30);
      const callsign = a.flight?.trim() || undefined;
      const cooperative = isCooperative(callsign, a.squawk);
      const nearest = findNearestAirport(a.lat!, a.lon!);
      const landingStatus = nearest
        ? getLandingStatus(onGround, altitudeM, verticalRateFpm / 196.85, nearest.distanceM)
        : 'unknown';
      return {
        id: a.hex.toUpperCase(),
        name: callsign || a.r?.trim() || `ICAO ${a.hex.toUpperCase()}`,
        type: cooperative ? 'neutral' : 'unknown',
        category: 'air',
        position: { lat: a.lat!, lng: a.lon!, altitude: altitudeM },
        heading: a.track || 0,
        speed: speedKnots,
        status: onGround ? 'inactive' : 'active',
        lastUpdate: Date.now(),
        metadata: {
          icao24: a.hex.toUpperCase(),
          callsign,
          originCountry: guessCountryFromRegistration(a.r),
          squawk: a.squawk || undefined,
          verticalRate: verticalRateFpm / 196.85, // ft/min to m/s
          onGround,
          source: 'ADS-B',
          cooperative,
          emergency: emergencyFromSquawk(a.squawk),
          aircraftType: a.t || undefined,
          registration: a.r || undefined,
          classification: classifyAircraftByMetadata(a.t || undefined, undefined, callsign),
          landingStatus,
          nearestAirport: nearest
            ? { icao: nearest.airport.icao, name: nearest.airport.name, distanceM: Math.round(nearest.distanceM) }
            : undefined,
        },
      } satisfies Asset;
    });
}

// Registration prefixes (ICAO Annex 7). US marks are "N" + digit, no hyphen.
const REGISTRATION_PREFIXES: [RegExp, string][] = [
  [/^N\d/, 'United States'],
  [/^C-/, 'Canada'],
  [/^G-/, 'United Kingdom'],
  [/^VH-/, 'Australia'],
  [/^D-/, 'Germany'],
  [/^F-/, 'France'],
  [/^JA/, 'Japan'],
  [/^HL/, 'South Korea'],
  [/^B-/, 'China'],
  [/^XA-|^XB-|^XC-/, 'Mexico'],
];

export function guessCountryFromRegistration(reg: string | null | undefined): string {
  if (!reg) return 'Unknown';
  const r = reg.toUpperCase();
  return REGISTRATION_PREFIXES.find(([re]) => re.test(r))?.[1] ?? 'Unknown';
}
