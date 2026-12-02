export type TrackSource = 'ADS-B' | 'Remote ID';

export interface Asset {
  id: string;
  /** 'neutral' = cooperative traffic known to ATC, 'unknown' = everything else. No IFF data, so never friend/hostile. */
  type: 'neutral' | 'unknown';
  category: 'air';
  name: string;
  position: {
    lat: number;
    lng: number;
    altitude?: number;
  };
  heading: number;
  speed: number;
  status: 'active' | 'inactive';
  lastUpdate: number;
  metadata?: {
    icao24?: string;
    callsign?: string;
    originCountry?: string;
    squawk?: string;
    verticalRate?: number;
    onGround?: boolean;
    source?: TrackSource;
    /** Transponder squawk assigned by ATC, so a controller is talking to this aircraft */
    cooperative?: boolean;
    emergency?: 'hijack' | 'radio failure' | 'general emergency';
    aircraftType?: string;
    registration?: string;
    operator?: string;
    imageUrl?: string;
    classification?: 'helicopter' | 'military' | 'cargo' | 'commercial' | 'general_aviation' | 'uas' | 'unknown';
    landingStatus?: 'landed' | 'landing' | 'departing' | 'airborne' | 'unknown';
    nearestAirport?: { icao: string; name: string; distanceM: number };
    /** Remote ID: where the drone pilot is standing */
    operatorPosition?: { lat: number; lng: number };
    operatorId?: string;
    threatScore?: {
      total: number;
      level: 'low' | 'medium' | 'high' | 'critical';
      factors: Record<string, number>;
      primaryFactor: string;
    };
  };
}

export interface Alert {
  id: string;
  type: 'threat' | 'asset_update' | 'system' | 'communication';
  severity: 'info' | 'warning' | 'critical';
  message: string;
  timestamp: number;
  acknowledged: boolean;
  acknowledgedBy?: string;
  acknowledgedAt?: number;
  ackReason?: string;
  relatedAssetId?: string;
  relatedGeofenceId?: string;
}

export interface Geofence {
  id: string;
  name: string;
  type: 'circle' | 'polygon';
  coordinates: number[][];
  radius?: number;
  alertOnEntry: boolean;
  alertOnExit: boolean;
}
