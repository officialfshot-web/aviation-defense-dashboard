'use client';

import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import type { Asset, Alert, Geofence } from '@/types/tactical';
import type { Basemap } from '@/components/TacticalMap';
import type TacticalMapComponent from '@/components/TacticalMap';
import { BASE_PRESETS, type Base } from '@/lib/bases';
import { fetchRealAircraft, aircraftToAssets, AdsbAircraft } from '@/lib/realtime';
import { fetchRemoteId, remoteIdToAsset, RemoteIdMessage } from '@/lib/remoteId';
import { scenarioAircraftAt, scenarioRemoteIdAt, SCENARIO_LENGTH_S, DRONE } from '@/lib/scenario';
import { useResponse, type ResponseEntry } from '@/components/useResponse';
import { ID_LABEL, DRILL_MAX, type IdCall } from '@/lib/drill';
import { etaSeconds } from '@/lib/intercept';
import { fetchAircraftInfo, AircraftInfo } from '@/lib/aircraftInfo';
import { fetchRouteByCallsign, RouteInfo } from '@/lib/routeInfo';
import { getAircraftTypeName } from '@/lib/aircraftTypes';
import { SAN_ANTONIO_GEOFENCES, predictPath, generateAlerts, haversineDistance, PredictedPath } from '@/lib/threatIntel';
import { NEARBY_AIRPORTS } from '@/lib/airports';
import { computeThreatScore } from '@/lib/threatScoring';
import { assetToCot, downloadText } from '@/lib/cot';
import {
  fetchAlerts, syncAlerts, acknowledgeAlertBackend, clearAcknowledgedAlertsBackend,
  buildIncidentReport, downloadIncidentReport, logIncident, alertKey, ACK_REASONS,
} from '@/lib/alertManager';

type Poi = { id: string; lat: number; lng: number; label: string };
type TrackPoint = { lat: number; lng: number; altitude?: number; timestamp: number };

const TacticalMap = dynamic(() => import('@/components/TacticalMap'), { ssr: false }) as React.ComponentType<React.ComponentProps<typeof TacticalMapComponent>>;

type Source = 'live' | 'scenario';

const BASEMAP_LABELS: Record<Basemap, string> = { dark: 'Dark', satellite: 'Satellite', street: 'Street', terrain: 'Terrain' };
const LEVEL_TEXT: Record<string, string> = { critical: 'text-critical', high: 'text-high', medium: 'text-medium', low: 'text-text-2' };
const SEVERITY_DOT: Record<Alert['severity'], string> = { critical: 'bg-critical', warning: 'bg-high', info: 'bg-text-3' };
const SEVERITY_TEXT: Record<Alert['severity'], string> = { critical: 'text-critical', warning: 'text-high', info: 'text-text-2' };
const SEVERITY_LABEL: Record<Alert['severity'], string> = { critical: 'Critical', warning: 'Warning', info: 'Info' };
const OPERATOR_KEY = 'cuas.operator';

const fmtTime = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtClock = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** Scenario alerts stay in memory: keep first-seen time and acknowledgment for a recurring situation. */
function mergeLocalAlerts(prev: Alert[], fresh: Alert[]): Alert[] {
  const known = new Set(prev.map(alertKey));
  const added = fresh.filter(a => !known.has(alertKey(a)));
  return [...added, ...prev].sort((a, b) => b.timestamp - a.timestamp).slice(0, 100);
}

function generateBaseGeofences(base: Base): Geofence[] {
  const innerRadius = Math.min(5000, base.radiusKm * 1000 * 0.15); // 15% of radius, max 5 km
  const outerRadius = Math.min(15000, base.radiusKm * 1000 * 0.5); // 50% of radius, max 15 km
  const at = `${base.lat.toFixed(4)}-${base.lng.toFixed(4)}`;
  return [
    { id: `base-inner-${at}`, name: 'Base perimeter', type: 'circle', coordinates: [[base.lng, base.lat]], radius: innerRadius, alertOnEntry: true, alertOnExit: false },
    { id: `base-outer-${at}`, name: 'Restricted airspace', type: 'circle', coordinates: [[base.lng, base.lat]], radius: outerRadius, alertOnEntry: true, alertOnExit: false },
  ];
}

function CloseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

const TONE_DOT: Record<ResponseEntry['tone'], string> = { accent: 'bg-accent', critical: 'bg-critical', high: 'bg-high', muted: 'bg-text-3' };
const fmtMinSec = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.round(Math.max(0, s) % 60)).padStart(2, '0')}`;

/** Identify, then respond: alert fighters for aircraft, the Remote ID pilot location for drones. */
function ResponseSection({ asset, response, live, policeEtaS }: {
  asset: Asset;
  response: ReturnType<typeof useResponse>;
  live: boolean;
  policeEtaS: number | null;
}) {
  const m = asset.metadata ?? {};
  const isDrone = m.source === 'Remote ID';
  const sortie = response.sortieFor(asset.id);
  const call = response.ids[asset.id];
  const policeSent = response.log.some(e => e.trackId === asset.id && e.text.startsWith('Pilot location sent'));
  const next = response.available;
  const base = sortie ? response.airbases.find(b => b.id === sortie.baseId) : undefined;

  const sortieStatus = !sortie ? ''
    : sortie.status === 'launching' ? 'launching'
    : sortie.status === 'outbound' ? `intercept in ${fmtMinSec(sortie.etaS ?? 0)}`
    : sortie.status === 'on-station' ? 'on station, visual ID made'
    : sortie.status === 'escorting' ? (sortie.order === 'divert' ? 'diverting it to land' : 'escorting it out')
    : 'returning to base';

  return (
    <div className="mx-4 mb-4 p-3 rounded-lg border border-accent/25 bg-accent/5">
      <div className="text-xs text-text-3 mb-2">Your identification</div>
      <div className="grid grid-cols-3 gap-1">
        {(['civilian', 'friendly', 'unknown'] as IdCall[]).map(c => (
          <button key={c} onClick={() => response.identify(asset, c)} aria-pressed={call === c} className="btn h-8 px-2 text-xs">{ID_LABEL[c]}</button>
        ))}
      </div>

      <div className="mt-3 text-xs text-text-3 mb-2">Response</div>
      {isDrone ? (
        <>
          <p className="text-xs text-text-2 leading-5">Fighters can&apos;t intercept a small drone. Remote ID broadcasts where its pilot is standing.</p>
          {policeSent ? (
            <div className="mt-2 text-xs text-accent">
              {policeEtaS !== null && policeEtaS > 0 ? `Police en route to the pilot · ${fmtMinSec(policeEtaS)}` : policeEtaS !== null ? 'Police reached the pilot' : 'Pilot location sent to police'}
            </div>
          ) : (
            <button onClick={() => response.notifyPolice(asset)} disabled={!m.operatorPosition} className="mt-2 btn btn-primary w-full">
              {m.operatorPosition ? 'Send pilot location to police' : 'No pilot location broadcast'}
            </button>
          )}
        </>
      ) : sortie ? (
        <>
          <div className="flex items-baseline gap-2 text-xs">
            <span className="font-mono text-accent">{sortie.callsign}</span>
            <span className="text-text-2">{sortieStatus}</span>
            <span className="flex-1" />
            <span className="font-mono text-text-3">{base?.icao}</span>
          </div>
          {sortie.status === 'on-station' && (
            <div className="mt-2 grid grid-cols-3 gap-1">
              <button onClick={() => response.order(asset, 'escort')} className="btn btn-primary h-8 px-2 text-xs">Escort out</button>
              <button onClick={() => response.order(asset, 'divert')} className="btn h-8 px-2 text-xs">Divert to land</button>
              <button onClick={() => response.order(asset, 'rtb')} className="btn h-8 px-2 text-xs">Release</button>
            </div>
          )}
          {(sortie.status === 'launching' || sortie.status === 'outbound') && (
            <button onClick={() => response.order(asset, 'rtb')} className="mt-2 btn btn-ghost h-8 w-full text-xs">Recall flight</button>
          )}
          {live && sortie.vid && (
            <p className="mt-2 text-[11px] text-text-3">Live track: orders are logged. The real aircraft is not simulated</p>
          )}
        </>
      ) : (
        <>
          {m.cooperative && <p className="text-xs text-text-3 mb-2 leading-5">Cooperative: ATC is talking to it. A scramble here spends an alert flight</p>}
          <button onClick={() => response.scramble(asset)} disabled={!next} className={`btn w-full ${m.cooperative ? '' : 'btn-primary'}`}>
            {next
              ? <>Scramble {next.callsign} <span className="opacity-60 font-mono">{next.base.icao} · {fmtMinSec(etaSeconds(next.base, asset.position))}</span></>
              : 'No alert flights available'}
          </button>
        </>
      )}
    </div>
  );
}

/** End of the demo drill: score, every scored step, and what to do next. */
function DrillDebrief({ score, log, onRestart, onLive, onExport }: {
  score: number;
  log: ResponseEntry[];
  onRestart: () => void;
  onLive: () => void;
  onExport: () => void;
}) {
  const scoredSteps = log.filter(e => e.points);
  const pct = Math.max(0, Math.round((score / DRILL_MAX) * 100));
  return (
    <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[480] panel w-[min(520px,calc(100%-2rem))] p-5" role="dialog" aria-labelledby="drill-title">
      <div className="flex items-baseline gap-3">
        <h2 id="drill-title" className="text-[15px] font-medium">Drill complete</h2>
        <span className="flex-1" />
        <span className={`font-mono tabular-nums text-2xl ${score < 0 ? 'text-critical' : 'text-text-1'}`}>{score}</span>
        <span className="font-mono text-xs text-text-3">/ {DRILL_MAX} · {pct}%</span>
      </div>
      <ol className="mt-4 grid gap-1.5 max-h-56 overflow-y-auto scroll-thin">
        {scoredSteps.length === 0 && <li className="text-xs text-text-3">No scored actions. Identify N7834Q and the drone, scramble, and respond</li>}
        {scoredSteps.map((e, i) => (
          <li key={i} className="grid grid-cols-[8px_36px_1fr_auto] items-baseline gap-2 text-xs">
            <span className={`size-2 rounded-full self-center ${TONE_DOT[e.tone]}`} />
            <span className="font-mono tabular-nums text-text-3">{fmtMinSec(e.scenarioS ?? 0)}</span>
            <span className="text-text-1">{e.text}</span>
            <span className={`font-mono tabular-nums ${e.points! > 0 ? 'text-accent' : 'text-critical'}`}>{e.points! > 0 ? `+${e.points}` : e.points}</span>
          </li>
        ))}
      </ol>
      <div className="mt-5 flex flex-wrap gap-2">
        <button onClick={onRestart} className="btn btn-primary">Run the drill again</button>
        <button onClick={onExport} className="btn">Export debrief</button>
        <button onClick={onLive} className="btn btn-ghost">Back to live</button>
      </div>
    </div>
  );
}

export default function Home() {
  const [source, setSource] = useState<Source>('live');
  const [scenarioStart, setScenarioStart] = useState(0);
  const [pausedAt, setPausedAt] = useState<number | null>(null);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [predictedPaths, setPredictedPaths] = useState<PredictedPath[]>([]);
  const [isLive, setIsLive] = useState(true);
  const [lastUpdate, setLastUpdate] = useState<string>('—');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedInfo, setSelectedInfo] = useState<AircraftInfo | null>(null);
  const [selectedInfoLoading, setSelectedInfoLoading] = useState(false);
  const [selectedImageError, setSelectedImageError] = useState(false);
  const [selectedRoute, setSelectedRoute] = useState<RouteInfo | null>(null);
  const [selectedRouteLoading, setSelectedRouteLoading] = useState(false);
  const [focusPosition, setFocusPosition] = useState<{ lat: number; lng: number } | null>(null);
  const [followAssetId, setFollowAssetId] = useState<string | null>(null);
  const [trackHistory, setTrackHistory] = useState<Record<string, TrackPoint[]>>({});
  const [firstSeen, setFirstSeen] = useState<Record<string, number>>({});
  const [customGeofences, setCustomGeofences] = useState<Geofence[]>([]);
  const [addingGeofence, setAddingGeofence] = useState(false);
  const [basemap, setBasemap] = useState<Basemap>('dark');
  const [showTracks, setShowTracks] = useState(true);
  const [showPredictedPaths, setShowPredictedPaths] = useState(true);
  const [baseLocation, setBaseLocation] = useState<Base>(BASE_PRESETS[0]);
  const [showBaseConfig, setShowBaseConfig] = useState(false);
  const [showMobileAlerts, setShowMobileAlerts] = useState(false);
  const [detailExpanded, setDetailExpanded] = useState(false);
  const [baseConfigForm, setBaseConfigForm] = useState<Base>(baseLocation);
  const [geoLoading, setGeoLoading] = useState(false);
  const [geoError, setGeoError] = useState<string | null>(null);
  const [isLoadingAircraft, setIsLoadingAircraft] = useState(false);
  const [aircraftImageMap, setAircraftImageMap] = useState<Record<string, string | null>>({});
  const [classificationMap, setClassificationMap] = useState<Record<string, string | null>>({});
  const [pois, setPois] = useState<Poi[]>([]);
  const [lastUpdateMs, setLastUpdateMs] = useState<number | null>(null);
  const [now, setNow] = useState<number>(() => Date.now());
  const [operatorName, setOperatorName] = useState('Operator');
  const [ackingId, setAckingId] = useState<string | null>(null);
  const [dbAvailable, setDbAvailable] = useState(true);
  // Scenario alerts, and live alerts on a deploy without a database, stay in memory
  const alertsLocal = source === 'scenario' || !dbAvailable;
  const [loggedIncidents, setLoggedIncidents] = useState<Record<string, number | 'failed'>>({});
  const allGeofencesRef = useRef<Geofence[]>([]);
  const trackHistoryRef = useRef<Record<string, TrackPoint[]>>({});

  const selected = useMemo(() => assets.find(a => a.id === selectedId) ?? null, [assets, selectedId]);
  const selectedIcao = selected?.metadata?.source === 'ADS-B' ? selected.metadata.icao24 : undefined;
  const selectedCallsign = selected?.metadata?.callsign;

  const scenarioClock = useCallback(
    () => Math.min(SCENARIO_LENGTH_S, Math.max(0, ((pausedAt ?? Date.now()) - scenarioStart) / 1000)),
    [pausedAt, scenarioStart],
  );
  const response = useResponse({
    assets,
    base: baseLocation,
    scenario: source === 'scenario',
    running: isLive && !(source === 'scenario' && scenarioClock() >= SCENARIO_LENGTH_S),
    scenarioClock,
    perimeterM: Math.min(5000, baseLocation.radiusKm * 150),
    restrictedM: Math.min(15000, baseLocation.radiusKm * 500),
    now,
  });
  const ordersRef = useRef(response.orders);
  useEffect(() => { ordersRef.current = response.orders; }, [response.orders]);

  // Live clock for data age and scenario time
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const saved = localStorage.getItem(OPERATOR_KEY);
    if (saved) setOperatorName(saved);
  }, []);

  useEffect(() => {
    if (showBaseConfig) {
      setBaseConfigForm(baseLocation);
      setGeoError(null);
      setGeoLoading(false);
    }
  }, [showBaseConfig, baseLocation]);

  // Photo / metadata and route for the selected aircraft (not re-fetched on every position update)
  useEffect(() => {
    setSelectedImageError(false);
    setSelectedRoute(null);
    setSelectedInfo(null);
    if (!selectedIcao) return;
    let cancelled = false;
    setSelectedInfoLoading(true);
    fetchAircraftInfo(selectedIcao).then(info => {
      if (cancelled) return;
      setSelectedInfo(info);
      setSelectedInfoLoading(false);
    });
    if (selectedCallsign) {
      setSelectedRouteLoading(true);
      fetchRouteByCallsign(selectedCallsign).then(route => {
        if (cancelled) return;
        setSelectedRoute(route);
        setSelectedRouteLoading(false);
      });
    }
    return () => { cancelled = true; };
  }, [selectedIcao, selectedCallsign]);

  // Photos and classification for visible aircraft (cached per ICAO24)
  useEffect(() => {
    const fetchImages = async () => {
      const newImageMap: Record<string, string | null> = { ...aircraftImageMap };
      const newClassMap: Record<string, string | null> = { ...classificationMap };
      const toFetch = assets
        .filter(a => a.metadata?.source === 'ADS-B' && a.metadata.icao24)
        .map(a => a.metadata!.icao24!)
        .filter((icao24, i, arr) => !(icao24 in newImageMap) && arr.indexOf(icao24) === i)
        .slice(0, 15); // limit per update to avoid API spam
      if (toFetch.length === 0) return;
      for (const icao24 of toFetch) {
        const info = await fetchAircraftInfo(icao24);
        newImageMap[icao24] = info?.imageUrl || null;
        newClassMap[icao24] = info?.classification || null;
      }
      setAircraftImageMap(newImageMap);
      setClassificationMap(newClassMap);
    };
    fetchImages();
  }, [assets]);

  // Track history per aircraft (last 20 points) and when each track first appeared
  useEffect(() => {
    setFirstSeen(prev => {
      const missing = assets.filter(a => !(a.id in prev));
      if (missing.length === 0) return prev;
      const t = Date.now();
      return { ...prev, ...Object.fromEntries(missing.map(a => [a.id, t])) };
    });
    setTrackHistory(prev => {
      const updated: Record<string, TrackPoint[]> = {};
      const t = Date.now();
      assets.forEach(asset => {
        const key = asset.metadata?.icao24 || asset.id;
        updated[key] = [...(prev[key] || []), { lat: asset.position.lat, lng: asset.position.lng, altitude: asset.position.altitude, timestamp: t }].slice(-20);
      });
      return updated;
    });
  }, [assets]);

  const allGeofences = useMemo(() => {
    const baseGeofences = generateBaseGeofences(baseLocation);
    return baseLocation.name.toLowerCase().includes('san antonio')
      ? [...SAN_ANTONIO_GEOFENCES, ...baseGeofences, ...customGeofences]
      : [...baseGeofences, ...customGeofences];
  }, [baseLocation, customGeofences]);
  useEffect(() => {
    allGeofencesRef.current = allGeofences;
    trackHistoryRef.current = trackHistory;
  }, [allGeofences, trackHistory]);

  // New sector: drop the previous sector's tracks while the new feed loads
  useEffect(() => {
    setAssets([]);
    setTrackHistory({});
  }, [baseLocation]);
  // One refresh path for both sources: live ADS-B + Remote ID, or the recorded scenario
  const refresh = useCallback(async () => {
    let adsb: AdsbAircraft[];
    let rid: RemoteIdMessage[];
    if (source === 'scenario') {
      const t = (Date.now() - scenarioStart) / 1000;
      adsb = scenarioAircraftAt(t, ordersRef.current);
      rid = scenarioRemoteIdAt(t, scenarioStart, ordersRef.current);
    } else {
      setIsLoadingAircraft(true);
      [adsb, rid] = await Promise.all([fetchRealAircraft(baseLocation), fetchRemoteId()]);
      setIsLoadingAircraft(false);
    }
    const tracks = [...aircraftToAssets(adsb), ...rid.map(remoteIdToAsset)].map(asset => ({
      ...asset,
      metadata: {
        ...asset.metadata,
        threatScore: computeThreatScore(asset, allGeofencesRef.current, trackHistoryRef.current[asset.metadata?.icao24 || asset.id]),
      },
    }));
    setAssets(tracks);
    const t = Date.now();
    setLastUpdateMs(t);
    setLastUpdate(fmtTime(t));
  }, [source, scenarioStart, baseLocation]);

  useEffect(() => {
    refresh();
    if (!isLive) return;
    const interval = setInterval(refresh, source === 'scenario' ? 2000 : 10000); // ADSB.lol polling interval
    return () => clearInterval(interval);
  }, [refresh, isLive, source]);

  // Live mode: the alert log is the database, when there is one
  useEffect(() => {
    if (source !== 'live') return;
    fetchAlerts().then(saved => (saved ? setAlerts(saved) : setDbAvailable(false)));
  }, [source]);


  // Predicted paths and alerts for tracks of interest
  useEffect(() => {
    setPredictedPaths(assets.filter(a => !a.metadata?.cooperative && !a.metadata?.onGround).map(asset => ({
      assetId: asset.name,
      positions: predictPath(asset, 300, 30),
    })));

    const fresh = generateAlerts(assets, allGeofences);
    if (alertsLocal) {
      setAlerts(prev => mergeLocalAlerts(prev, fresh));
      return;
    }
    if (fresh.length === 0) return;
    syncAlerts(fresh)
      .then(ok => (ok ? fetchAlerts() : null))
      .then(saved => {
        if (saved) return setAlerts(saved);
        setDbAvailable(false);
        setAlerts(prev => mergeLocalAlerts(prev, fresh));
      });
  }, [assets, allGeofences, alertsLocal]);

  const selectItem = (item: Asset) => {
    setSelectedId(item.id);
    setFocusPosition({ lat: item.position.lat, lng: item.position.lng });
  };

  const resetPicture = () => {
    setAssets([]);
    setAlerts([]);
    setTrackHistory({});
    setFirstSeen({});
    setSelectedId(null);
    setFollowAssetId(null);
    setLoggedIncidents({});
  };

  const startScenario = () => {
    resetPicture();
    response.reset();
    setBaseLocation(BASE_PRESETS[0]);
    setScenarioStart(Date.now());
    setPausedAt(null);
    setIsLive(true);
    setSource('scenario');
    setFocusPosition({ lat: BASE_PRESETS[0].lat, lng: BASE_PRESETS[0].lng });
  };

  const stopScenario = () => {
    resetPicture();
    setPausedAt(null);
    setIsLive(true);
    setSource('live');
  };

  const toggleLive = useCallback(() => {
    if (source === 'scenario') {
      if (isLive) {
        setPausedAt(Date.now());
      } else if (pausedAt) {
        const pausedFor = Date.now() - pausedAt;
        setScenarioStart(s => s + pausedFor);
        setPausedAt(null);
      }
    }
    setIsLive(!isLive);
  }, [source, isLive, pausedAt]);

  const acknowledge = useCallback(async (alert: Alert, reason: string) => {
    setAckingId(null);
    if (alertsLocal) {
      setAlerts(prev => prev.map(a => a.id === alert.id
        ? { ...a, acknowledged: true, acknowledgedBy: operatorName, acknowledgedAt: Date.now(), ackReason: reason }
        : a));
      return;
    }
    await acknowledgeAlertBackend(alert.id, operatorName, reason);
    const saved = await fetchAlerts();
    if (saved) setAlerts(saved);
  }, [alertsLocal, operatorName]);

  const clearAcknowledged = async () => {
    if (alertsLocal) {
      setAlerts(prev => prev.filter(a => !a.acknowledged));
      return;
    }
    await clearAcknowledgedAlertsBackend();
    const saved = await fetchAlerts();
    if (saved) setAlerts(saved);
  };

  const exportReport = () => downloadIncidentReport(buildIncidentReport(alerts, assets, operatorName, source));

  // Keyboard shortcuts
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.code === 'Escape') {
        setSelectedId(null);
        setFocusPosition(null);
        setAddingGeofence(false);
        setShowBaseConfig(false);
        setAckingId(null);
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select')) return; // don't hijack typing
      if (e.code === 'Space') {
        e.preventDefault();
        toggleLive();
      }
      if (e.code === 'KeyA') {
        const latest = alerts.find(a => !a.acknowledged);
        if (latest) acknowledge(latest, 'Seen');
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [alerts, toggleLive, acknowledge]);

  const unacked = alerts.filter(a => !a.acknowledged).length;
  const ofInterest = useMemo(
    () => assets
      .filter(a => !a.metadata?.cooperative && !a.metadata?.onGround)
      .sort((a, b) => (b.metadata?.threatScore?.total ?? 0) - (a.metadata?.threatScore?.total ?? 0)),
    [assets],
  );
  const highRisk = assets.filter(a => a.metadata?.threatScore && ['high', 'critical'].includes(a.metadata.threatScore.level)).length;
  const ageS = lastUpdateMs ? Math.max(0, Math.floor((now - lastUpdateMs) / 1000)) : null;
  const feedDot = !isLive || ageS === null ? 'bg-text-3' : ageS > 60 ? 'bg-critical' : ageS > 30 ? 'bg-high' : 'bg-accent';
  const scenarioT = source === 'scenario'
    ? Math.min(SCENARIO_LENGTH_S, Math.max(0, ((pausedAt ?? now) - scenarioStart) / 1000))
    : 0;

  const stats: { label: string; value: number; tone?: string }[] = [
    { label: 'Tracks', value: assets.length },
    { label: 'Of interest', value: ofInterest.length, tone: ofInterest.length ? 'text-high' : undefined },
    { label: 'High risk', value: highRisk, tone: highRisk ? 'text-critical' : undefined },
    { label: 'Zones', value: allGeofences.length },
  ];

  const alertRow = (alert: Alert) => {
    const related = alert.relatedAssetId ? assets.find(a => a.id === alert.relatedAssetId) : undefined;
    return (
      <li
        key={alert.id}
        onClick={() => related && selectItem(related)}
        className={`px-4 py-3 border-b border-line transition-colors ${related ? 'cursor-pointer hover:bg-surface-2' : ''} ${alert.acknowledged ? 'opacity-50' : ''}`}
        title={related ? 'Show on map' : undefined}
      >
        <div className="flex items-center gap-2 text-xs">
          <span className={`size-2 rounded-full ${SEVERITY_DOT[alert.severity]}`} />
          <span className={SEVERITY_TEXT[alert.severity]}>{SEVERITY_LABEL[alert.severity]}</span>
          <span className="flex-1" />
          <span className="font-mono tabular-nums text-text-3">{fmtTime(alert.timestamp)}</span>
        </div>
        <p className="mt-1 leading-5 text-text-1">{alert.message}</p>
        <div className="mt-2 text-xs" onClick={e => e.stopPropagation()}>
          {alert.acknowledged ? (
            <span className="text-text-3">
              {alert.ackReason ?? 'Acknowledged'} · {alert.acknowledgedBy}{alert.acknowledgedAt ? ` at ${fmtTime(alert.acknowledgedAt)}` : ''}
            </span>
          ) : ackingId === alert.id ? (
            <div className="flex flex-wrap gap-1">
              {ACK_REASONS.map(r => (
                <button key={r} onClick={() => acknowledge(alert, r)} className="btn h-7 px-2 text-xs">{r}</button>
              ))}
              <button onClick={() => setAckingId(null)} className="btn btn-ghost h-7 px-2 text-xs">Cancel</button>
            </div>
          ) : (
            <button onClick={() => setAckingId(alert.id)} className="btn h-7 px-2 text-xs">Acknowledge</button>
          )}
        </div>
      </li>
    );
  };

  const sidePanel = (onClose?: () => void) => (
    <>
      {/* Header shows these from xl up */}
      <dl className="xl:hidden shrink-0 grid grid-cols-4 gap-2 px-4 py-3 border-b border-line">
        {stats.map(s => (
          <div key={s.label}>
            <dt className="text-[11px] text-text-3 whitespace-nowrap">{s.label}</dt>
            <dd className={`font-mono tabular-nums ${s.tone ?? 'text-text-1'}`}>{s.value}</dd>
          </div>
        ))}
      </dl>

      <section className="shrink-0 border-b border-line" aria-label="Tracks of interest">
        <div className="h-10 flex items-center gap-2 px-4">
          <span className="font-medium">Tracks of interest</span>
          <span className="font-mono tabular-nums text-xs text-text-3">{ofInterest.length}</span>
          <span className="flex-1" />
          {onClose && (
            <button onClick={onClose} className="btn btn-ghost h-7 w-7 px-0" aria-label="Close panel"><CloseIcon /></button>
          )}
        </div>
        <ul className="max-h-44 overflow-y-auto scroll-thin pb-2">
          {ofInterest.length === 0 && (
            <li className="px-4 pb-2 text-xs text-text-3">Every airborne track is cooperative traffic</li>
          )}
          {ofInterest.slice(0, 8).map(a => {
            const score = a.metadata?.threatScore;
            return (
              <li key={a.id}>
                <button
                  onClick={() => selectItem(a)}
                  aria-pressed={a.id === selectedId}
                  className="w-full h-8 px-4 grid grid-cols-[1fr_auto_32px] items-center gap-2 text-left hover:bg-surface-2 aria-pressed:bg-surface-2 transition-colors"
                >
                  <span className="truncate">{a.name}</span>
                  {response.sortieFor(a.id)
                    ? <span className="text-xs font-mono text-accent">{response.sortieFor(a.id)!.callsign}</span>
                    : <span className="text-xs text-text-3">{a.metadata?.emergency ? `Squawk ${a.metadata.squawk}` : response.ids[a.id] ? ID_LABEL[response.ids[a.id]] : a.metadata?.source}</span>}
                  <span className={`font-mono tabular-nums text-right ${LEVEL_TEXT[score?.level ?? 'low']}`}>{score?.total ?? '—'}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>

      <div className="h-12 shrink-0 flex items-center gap-2 px-4 border-b border-line">
        <span className="font-medium">Alerts</span>
        <span className={`font-mono tabular-nums text-xs ${unacked ? 'text-critical' : 'text-text-3'}`}>{unacked} open</span>
        {!dbAvailable && source === 'live' && (
          <span className="text-xs text-text-3" title="No database on this deploy, so alerts and acknowledgments last until the page reloads">Not saved</span>
        )}
        <span className="flex-1" />
        <button onClick={clearAcknowledged} className="btn btn-ghost h-7 px-2 text-xs">Clear acknowledged</button>
      </div>
      <ul className="flex-1 min-h-0 overflow-y-auto scroll-thin">
        {alerts.length === 0 && (
          <li className="px-4 py-8 text-center">
            <div className="text-text-2">No active alerts</div>
            <div className="mt-1 text-xs text-text-3">Zone entries by non-cooperative tracks and emergency squawks show up here</div>
          </li>
        )}
        {alerts.slice(0, 30).map(alertRow)}
        {alerts.length > 30 && (
          <li className="px-4 py-3 text-xs text-text-3">Showing 30 of {alerts.length}. Export the report for the full log</li>
        )}
      </ul>
    </>
  );

  const followId = selected?.id ?? null;
  const score = selected?.metadata?.threatScore;
  const timeline = selected
    ? [
        ...(firstSeen[selected.id]
          ? [{ t: firstSeen[selected.id], text: `First seen via ${selected.metadata?.source}`, tone: 'bg-text-3' }]
          : []),
        ...alerts.filter(a => a.relatedAssetId === selected.id).flatMap(a => [
          { t: a.timestamp, text: a.message, tone: SEVERITY_DOT[a.severity] },
          ...(a.acknowledged && a.acknowledgedAt
            ? [{ t: a.acknowledgedAt, text: `${a.ackReason ?? 'Acknowledged'} · ${a.acknowledgedBy}`, tone: 'bg-accent' }]
            : []),
        ]),
        ...response.log.filter(e => e.trackId === selected.id).map(e => ({
          t: e.at,
          text: e.points ? `${e.text} (${e.points > 0 ? '+' : ''}${e.points})` : e.text,
          tone: TONE_DOT[e.tone],
        })),
        ...(typeof loggedIncidents[selected.id] === 'number'
          ? [{ t: loggedIncidents[selected.id] as number, text: `Incident logged by ${operatorName}`, tone: 'bg-accent' }]
          : []),
      ].sort((a, b) => a.t - b.t)
    : [];

  return (
    <div className="relative w-full h-screen bg-bg flex flex-col overflow-hidden">
      {/* Header */}
      <header className="h-12 shrink-0 flex items-center gap-2 md:gap-4 px-3 md:px-4 border-b border-line bg-surface z-20">
        <div className="flex items-center gap-2 shrink-0">
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden>
            <circle cx="9" cy="9" r="7.25" stroke="var(--text-3)" strokeWidth="1.5" />
            <circle cx="9" cy="9" r="3.75" stroke="var(--text-2)" strokeWidth="1.5" />
            <circle cx="9" cy="9" r="1.5" fill="var(--accent)" />
          </svg>
          <span className="font-medium">Counter-UAS</span>
          <span className="hidden xl:inline text-text-3">Base security</span>
        </div>
        <div className="hidden md:block h-4 w-px bg-line-strong" />
        <button
          onClick={() => setShowBaseConfig(true)}
          disabled={source === 'scenario'}
          className="btn btn-ghost min-w-0 px-2 disabled:opacity-100 disabled:cursor-default"
          title={source === 'scenario' ? 'The scenario is recorded over San Antonio' : 'Change operating base'}
        >
          <span className="truncate max-w-[120px] md:max-w-[240px] text-text-1">{baseLocation.name}</span>
          <span className="hidden md:inline font-mono tabular-nums text-text-3">{baseLocation.radiusKm} km</span>
        </button>
        <Link href="/" className="btn btn-primary h-8 px-3">Play</Link>

        <span className="flex-1" />

        <dl className="hidden xl:flex items-baseline gap-6">
          {stats.map(s => (
            <div key={s.label} className="flex items-baseline gap-2">
              <dt className="text-xs text-text-3 whitespace-nowrap">{s.label}</dt>
              <dd className={`font-mono tabular-nums ${s.tone ?? 'text-text-1'}`}>{s.value}</dd>
            </div>
          ))}
        </dl>
        <div className="hidden xl:block h-4 w-px bg-line-strong" />

        {source === 'scenario' ? (
          <div className="flex items-center gap-2 shrink-0">
            <span className={`size-2 rounded-full ${isLive ? 'bg-medium' : 'bg-text-3'}`} />
            <span className="hidden sm:inline text-text-2">Recorded scenario</span>
            <span className="font-mono tabular-nums text-xs text-text-3 whitespace-nowrap">
              {fmtClock(scenarioT)} / {fmtClock(SCENARIO_LENGTH_S)}
            </span>
            <span className="text-xs text-text-3">Drill</span>
            <span className={`font-mono tabular-nums ${response.drillScore < 0 ? 'text-critical' : 'text-text-1'}`}>{response.drillScore}</span>
            <button onClick={startScenario} className="hidden md:inline-flex btn">Restart</button>
          </div>
        ) : (
          <div className="flex items-center gap-2 shrink-0" title={`Last update ${lastUpdate}`}>
            <span className={`size-2 rounded-full ${feedDot}`} />
            <span className="hidden sm:inline text-text-2">{isLive ? (isLoadingAircraft ? 'Updating' : 'Live') : 'Paused'}</span>
            <span className="font-mono tabular-nums text-xs text-text-3 w-16 whitespace-nowrap">{ageS === null ? '—' : `${ageS}s ago`}</span>
          </div>
        )}
        <button onClick={toggleLive} className="hidden md:inline-flex btn w-28" aria-pressed={!isLive}>
          {isLive ? 'Pause' : 'Resume'}
        </button>
      </header>

      <div className="flex-1 min-h-0 flex">
        <main className="relative flex-1 min-w-0">
          <TacticalMap
            assets={assets}
            geofences={allGeofences}
            predictedPaths={predictedPaths}
            pois={pois}
            focusPosition={focusPosition}
            baseLocation={baseLocation}
            basemap={basemap}
            aircraftImageMap={aircraftImageMap}
            classificationMap={classificationMap}
            trackHistory={trackHistory}
            showTracks={showTracks}
            showPredictedPaths={showPredictedPaths}
            followAssetId={followAssetId}
            selectedId={selectedId}
            onAssetClick={selectItem}
            onMapClick={(lat, lng) => {
              if (!addingGeofence) return;
              setCustomGeofences(prev => [...prev, {
                id: `custom-${Date.now()}`,
                name: `Custom zone ${prev.length + 1}`,
                type: 'circle',
                coordinates: [[lng, lat]],
                radius: 2000,
                alertOnEntry: true,
                alertOnExit: false,
              }]);
              setAddingGeofence(false);
            }}
            onMapRightClick={(lat, lng) => {
              setPois(prev => [...prev, { id: `poi-${Date.now()}`, lat, lng, label: `POI ${prev.length + 1}` }]);
            }}
            onPoiClick={(poi) => setFocusPosition({ lat: poi.lat, lng: poi.lng })}
            airbases={response.airbases}
            sorties={response.sorties}
          />

          {addingGeofence && (
            <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[450] panel flex items-center gap-4 pl-4 pr-2 h-12 whitespace-nowrap">
              <span className="text-text-2"><span className="hidden md:inline">Click</span><span className="md:hidden">Tap</span> the map to place a 2 km zone</span>
              <button onClick={() => setAddingGeofence(false)} className="btn">Cancel</button>
            </div>
          )}

          {source === 'scenario' && scenarioT >= SCENARIO_LENGTH_S && (
            <DrillDebrief
              score={response.drillScore}
              log={response.log}
              onRestart={startScenario}
              onLive={stopScenario}
              onExport={() => downloadText(`drill-debrief-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
                JSON.stringify({ operator: operatorName, score: response.drillScore, max: DRILL_MAX, log: response.log }, null, 2), 'application/json')}
            />
          )}

          {/* Desktop map controls */}
          <div className="hidden md:block absolute bottom-4 left-4 z-[450] panel w-60 p-3 max-h-[calc(100%-6rem)] overflow-y-auto scroll-thin">
            <div className="text-xs text-text-3 mb-2">Data</div>
            <div className="grid grid-cols-2 gap-1">
              <button onClick={() => source !== 'live' && stopScenario()} aria-pressed={source === 'live'} className="btn">Live feed</button>
              <button onClick={startScenario} aria-pressed={source === 'scenario'} className="btn">Demo scenario</button>
            </div>

            <div className="my-3 h-px bg-line" />
            <div className="text-xs text-text-3 mb-2">Map</div>
            <div className="grid grid-cols-2 gap-1">
              {(Object.keys(BASEMAP_LABELS) as Basemap[]).map(b => (
                <button key={b} onClick={() => setBasemap(b)} aria-pressed={basemap === b} className="btn">
                  {BASEMAP_LABELS[b]}
                </button>
              ))}
              <button onClick={() => setShowTracks(v => !v)} aria-pressed={showTracks} className="btn">Tracks</button>
              <button onClick={() => setShowPredictedPaths(v => !v)} aria-pressed={showPredictedPaths} className="btn">Paths</button>
            </div>

            <div className="my-3 h-px bg-line" />
            <div className="text-xs text-text-3 mb-2">Actions</div>
            <div className="grid gap-1">
              <button onClick={() => setFocusPosition({ lat: baseLocation.lat, lng: baseLocation.lng })} className="btn justify-start">
                Center on base
              </button>
              <button onClick={() => setAddingGeofence(v => !v)} aria-pressed={addingGeofence} className="btn justify-start">
                Add geofence
              </button>
              <button onClick={() => setPois([])} disabled={pois.length === 0} className="btn justify-between">
                Clear POIs <span className="font-mono tabular-nums text-text-3">{pois.length}</span>
              </button>
              <button onClick={exportReport} className="btn justify-start">Export report</button>
            </div>

            <div className="my-3 h-px bg-line" />
            <dl className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 text-xs text-text-2">
              <dt><span className="kbd">Space</span></dt><dd>Pause or resume</dd>
              <dt><span className="kbd">A</span></dt><dd>Acknowledge latest alert</dd>
              <dt><span className="kbd">Esc</span></dt><dd>Clear selection</dd>
              <dt><span className="kbd">Right click</span></dt><dd>Drop a POI</dd>
            </dl>
          </div>

          {/* Mobile control bar */}
          <nav className="md:hidden absolute bottom-2 left-2 right-2 z-[450] panel p-1 grid grid-cols-5 gap-1">
            <button onClick={toggleLive} aria-pressed={!isLive} className="btn btn-ghost h-10 px-0">
              {isLive ? 'Pause' : 'Resume'}
            </button>
            <button onClick={() => (source === 'live' ? startScenario() : stopScenario())} aria-pressed={source === 'scenario'} className="btn btn-ghost h-10 px-0">
              Demo
            </button>
            <button
              onClick={() => {
                const order = Object.keys(BASEMAP_LABELS) as Basemap[];
                setBasemap(order[(order.indexOf(basemap) + 1) % order.length]);
              }}
              className="btn btn-ghost h-10 px-0"
            >
              {BASEMAP_LABELS[basemap]}
            </button>
            <button onClick={() => setAddingGeofence(v => !v)} aria-pressed={addingGeofence} className="btn btn-ghost h-10 px-0">
              Zone
            </button>
            <button onClick={() => setShowMobileAlerts(v => !v)} aria-pressed={showMobileAlerts} className="btn btn-ghost h-10 px-0 gap-1">
              Alerts
              {unacked > 0 && <span className="font-mono tabular-nums text-critical">{unacked}</span>}
            </button>
          </nav>

          {showMobileAlerts && (
            <div className="md:hidden absolute left-2 right-2 bottom-16 z-[460] panel max-h-[65vh] flex flex-col overflow-hidden">
              {sidePanel(() => setShowMobileAlerts(false))}
            </div>
          )}

          {/* Selected track */}
          {selected && (
            <section
              className={`absolute z-[470] panel overflow-y-auto scroll-thin bottom-0 left-0 right-0 rounded-b-none ${detailExpanded ? 'max-h-[85vh]' : 'max-h-[45vh]'} md:bottom-auto md:left-auto md:top-4 md:right-4 md:w-[360px] md:max-h-[calc(100%-2rem)] md:rounded-b-xl`}
              aria-label="Selected track"
            >
              <button
                className="md:hidden w-full flex justify-center pt-2 pb-1"
                onClick={() => setDetailExpanded(v => !v)}
                aria-label={detailExpanded ? 'Collapse details' : 'Expand details'}
              >
                <span className="w-10 h-1 rounded-full bg-surface-3" />
              </button>

              {(() => {
                const m = selected.metadata ?? {};
                const isDrone = m.source === 'Remote ID';
                const classification = selectedInfo?.classification || m.classification || 'unknown';
                const airport = m.nearestAirport;
                const frequencies = airport ? NEARBY_AIRPORTS.find(a => a.icao === airport.icao)?.frequencies : undefined;
                const pilotDistance = m.operatorPosition
                  ? haversineDistance(m.operatorPosition.lat, m.operatorPosition.lng, selected.position.lat, selected.position.lng)
                  : null;
                const rows: [string, React.ReactNode, boolean?][] = isDrone
                  ? [
                      ['UAS ID', <span key="u" className="font-mono">{selected.id.replace('RID-', '')}</span>],
                      ['Operator ID', m.operatorId ?? 'Not broadcast'],
                      ['Pilot position', m.operatorPosition ? `${m.operatorPosition.lat.toFixed(5)}, ${m.operatorPosition.lng.toFixed(5)}` : 'Not broadcast'],
                      ['Pilot to drone', pilotDistance !== null ? `${(pilotDistance / 1000).toFixed(2)} km` : undefined],
                      ['Position', `${selected.position.lat.toFixed(5)}, ${selected.position.lng.toFixed(5)}`],
                    ]
                  : [
                      ['Squawk', m.squawk ? `${m.squawk}${m.emergency ? ` · ${m.emergency}` : m.cooperative ? ' · ATC assigned' : m.squawk === '1200' ? ' · VFR, not with ATC' : ''}` : 'None'],
                      ['Class', classification.replace('_', ' ')],
                      ['Registration', selectedInfo?.registration ?? m.registration, true],
                      ['Operator', selectedInfo?.operator, true],
                      ['Status', m.landingStatus, true],
                      ['ICAO24', m.icao24, true],
                      ['Vertical rate', m.verticalRate !== undefined ? `${Math.round(m.verticalRate)} m/s` : undefined, true],
                      ['Origin', m.originCountry, true],
                      ['Position', `${selected.position.lat.toFixed(4)}, ${selected.position.lng.toFixed(4)}`],
                    ];

                return (
                  <>
                    <div className="flex items-start gap-2 p-4 pb-3">
                      <div className="min-w-0 flex-1">
                        <h2 className="text-[15px] font-medium truncate">{selected.name}</h2>
                        <div className="text-xs text-text-2 truncate">
                          {isDrone ? 'Small UAS · Remote ID' : `${getAircraftTypeName(selectedInfo?.type || m.aircraftType)} · ${m.cooperative ? 'Cooperative' : 'Not cooperative'}`}
                        </div>
                      </div>
                      <button
                        onClick={() => setFollowAssetId(followAssetId === followId ? null : followId)}
                        aria-pressed={followAssetId === followId}
                        className="btn h-7 px-2 text-xs"
                      >
                        {followAssetId === followId ? 'Following' : 'Follow'}
                      </button>
                      <button onClick={() => setSelectedId(null)} className="btn btn-ghost h-7 w-7 px-0" aria-label="Close details">
                        <CloseIcon />
                      </button>
                    </div>

                    <ResponseSection
                      asset={selected}
                      response={response}
                      live={source === 'live'}
                      policeEtaS={response.orders[selected.id]?.kind === 'police' ? response.orders[selected.id].at + DRONE.policeResponseS - scenarioT : null}
                    />

                    {!isDrone && (
                      <div className="px-4">
                        {selectedInfo?.imageUrl && !selectedImageError ? (
                          <figure>
                            <img
                              src={selectedInfo.imageUrl}
                              alt={`Photo of ${getAircraftTypeName(selectedInfo.type || m.aircraftType)}`}
                              className="w-full h-40 object-cover rounded-lg bg-bg"
                              loading="lazy"
                              onError={() => setSelectedImageError(true)}
                            />
                            <figcaption className="mt-1 text-[11px] text-text-3">Photo · Wikimedia Commons, same type, not this airframe</figcaption>
                          </figure>
                        ) : (
                          <div className="h-24 rounded-lg bg-bg border border-line flex items-center justify-center text-xs text-text-3">
                            {selectedInfoLoading ? 'Loading photo' : 'No photo on file'}
                          </div>
                        )}
                      </div>
                    )}

                    <dl className="grid grid-cols-3 gap-2 px-4 py-4">
                      {[
                        ['Altitude', selected.position.altitude ? `${Math.round(selected.position.altitude).toLocaleString('en-US')} m` : '—'],
                        ['Speed', `${Math.round(selected.speed)} kn`],
                        ['Heading', `${Math.round(selected.heading).toString().padStart(3, '0')}°`],
                      ].map(([label, value]) => (
                        <div key={label}>
                          <dt className="text-xs text-text-3">{label}</dt>
                          <dd className="mt-1 font-mono tabular-nums text-[15px]">{value}</dd>
                        </div>
                      ))}
                    </dl>

                    {score && (
                      <div className="mx-4 mb-4 p-3 rounded-lg bg-bg border border-line">
                        <div className="flex items-baseline gap-2">
                          <span className="text-xs text-text-3">Threat score</span>
                          <span className="flex-1" />
                          <span className={`font-mono tabular-nums text-2xl leading-none ${LEVEL_TEXT[score.level]}`}>{score.total}</span>
                          <span className="font-mono text-xs text-text-3">/100</span>
                        </div>
                        <div className="mt-1 text-xs text-text-2">
                          <span className={`capitalize ${LEVEL_TEXT[score.level]}`}>{score.level}</span> · driven by {score.primaryFactor}
                        </div>
                        <ul className="mt-3 grid gap-2">
                          {Object.entries(score.factors).map(([factor, value]) => (
                            <li key={factor} className="grid grid-cols-[96px_1fr_28px] items-center gap-2 text-xs">
                              <span className="text-text-2 first-letter:uppercase truncate">
                                {factor.replace('Score', '').replace(/([A-Z])/g, ' $1').trim().toLowerCase()}
                              </span>
                              <span className="h-1 rounded-full bg-surface-3 overflow-hidden">
                                <span
                                  className={`block h-full rounded-full ${value > 60 ? 'bg-critical' : value > 35 ? 'bg-high' : 'bg-text-3'}`}
                                  style={{ width: `${Math.min(100, Math.max(0, value))}%` }}
                                />
                              </span>
                              <span className="font-mono tabular-nums text-right text-text-2">{Math.round(value)}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <dl className="px-4 grid grid-cols-[112px_1fr] gap-y-2 text-xs">
                      {rows.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([label, value, desktopOnly]) => (
                        <div key={label} className={desktopOnly ? 'hidden md:contents' : 'contents'}>
                          <dt className="text-text-3">{label}</dt>
                          <dd className="text-text-1 first-letter:uppercase break-words">{value}</dd>
                        </div>
                      ))}
                    </dl>

                    {timeline.length > 0 && (
                      <div className="mx-4 mt-4 pt-4 border-t border-line">
                        <div className="text-xs text-text-3 mb-2">Timeline</div>
                        <ol className="grid gap-2">
                          {timeline.map((e, i) => (
                            <li key={i} className="grid grid-cols-[8px_56px_1fr] items-baseline gap-2 text-xs">
                              <span className={`size-2 rounded-full self-center ${e.tone}`} />
                              <span className="font-mono tabular-nums text-text-3">{fmtTime(e.t)}</span>
                              <span className="text-text-1">{e.text}</span>
                            </li>
                          ))}
                        </ol>
                      </div>
                    )}

                    {!isDrone && (selectedRoute || selectedRouteLoading) && (
                      <div className="mx-4 mt-4 pt-4 border-t border-line">
                        <div className="text-xs text-text-3 mb-2">Route</div>
                        {selectedRoute?.route ? (
                          <div className="flex items-center gap-3 font-mono tabular-nums">
                            <span className="text-[15px]">{selectedRoute.origin || '—'}</span>
                            <span className="flex-1 h-px bg-line-strong" />
                            <span className="text-[15px]">{selectedRoute.destination || '—'}</span>
                          </div>
                        ) : (
                          <div className="text-xs text-text-3">{selectedRouteLoading ? 'Looking up route' : 'No route on file for this callsign'}</div>
                        )}
                      </div>
                    )}

                    {!isDrone && airport && (
                      <div className="hidden md:block mx-4 mt-4 pt-4 border-t border-line">
                        <div className="flex items-baseline gap-2 text-xs">
                          <span className="text-text-3">Nearest airport</span>
                          <span className="flex-1" />
                          <span className="font-mono tabular-nums text-text-3">{(airport.distanceM / 1000).toFixed(1)} km</span>
                        </div>
                        <div className="mt-1"><span className="font-mono">{airport.icao}</span> <span className="text-text-2">{airport.name}</span></div>
                        {frequencies && frequencies.length > 0 && (
                          <div className="mt-2 grid grid-cols-3 gap-1">
                            {frequencies.map(f => (
                              <div key={f.name} className="rounded-md bg-bg border border-line px-2 py-1">
                                <div className="text-[11px] text-text-3">{f.name}</div>
                                <div className="font-mono tabular-nums text-xs">{f.freq}</div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2 p-4">
                      {isDrone && m.operatorPosition ? (
                        <button onClick={() => setFocusPosition(m.operatorPosition!)} className="btn">Center on pilot</button>
                      ) : (
                        <button onClick={() => setFocusPosition({ lat: selected.position.lat, lng: selected.position.lng })} className="btn">Center on map</button>
                      )}
                      <button
                        onClick={() => downloadText(`${selected.name.replace(/\W+/g, '-')}.cot`, assetToCot(selected))}
                        className="btn"
                        title="Cursor-on-Target event for ATAK / WinTAK"
                      >
                        Export CoT
                      </button>
                      <button
                        onClick={async () => {
                          const note = source === 'scenario' ? `${operatorName} (scenario)` : operatorName;
                          const id = await logIncident(selected, alerts, note);
                          setLoggedIncidents(prev => ({ ...prev, [selected.id]: id ? Date.now() : 'failed' }));
                        }}
                        disabled={typeof loggedIncidents[selected.id] === 'number'}
                        className="btn btn-primary col-span-2"
                      >
                        {typeof loggedIncidents[selected.id] === 'number' ? 'Incident logged' : loggedIncidents[selected.id] === 'failed' ? 'Logging failed, retry' : 'Log incident'}
                      </button>
                    </div>
                  </>
                );
              })()}
            </section>
          )}
        </main>

        <aside className="hidden md:flex w-80 shrink-0 flex-col border-l border-line bg-surface">
          {sidePanel()}
        </aside>
      </div>

      {/* Operating base dialog */}
      {showBaseConfig && (
        <div className="absolute inset-0 z-[1000] flex items-center justify-center bg-black/60 p-4" onClick={() => setShowBaseConfig(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="base-dialog-title"
            className="panel w-full max-w-[420px] p-5"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <h2 id="base-dialog-title" className="text-[15px] font-medium">Operating base</h2>
              <button onClick={() => setShowBaseConfig(false)} className="btn btn-ghost h-7 w-7 px-0" aria-label="Close"><CloseIcon /></button>
            </div>

            <label className="grid gap-1 text-xs text-text-2 mb-5">
              Your name, recorded on acknowledgments
              <input
                type="text"
                maxLength={40}
                value={operatorName}
                onChange={e => {
                  setOperatorName(e.target.value);
                  localStorage.setItem(OPERATOR_KEY, e.target.value);
                }}
                className="input"
              />
            </label>

            <div className="text-xs text-text-3 mb-2">Presets</div>
            <div className="grid grid-cols-2 gap-1 mb-5">
              {BASE_PRESETS.map(preset => (
                <button
                  key={preset.name}
                  onClick={() => {
                    setBaseLocation(preset);
                    setShowBaseConfig(false);
                  }}
                  aria-pressed={baseLocation.name === preset.name}
                  className="btn justify-start h-10"
                >
                  <span className="truncate">{preset.name}</span>
                </button>
              ))}
            </div>

            <div className="text-xs text-text-3 mb-2">Custom</div>
            <div className="grid grid-cols-2 gap-2 mb-2">
              <label className="grid gap-1 text-xs text-text-2">
                Latitude
                <input
                  type="number"
                  step="0.0001"
                  value={baseConfigForm.lat}
                  onChange={e => setBaseConfigForm(prev => ({ ...prev, lat: Math.max(-90, Math.min(90, parseFloat(e.target.value) || 0)) }))}
                  className="input font-mono tabular-nums"
                />
              </label>
              <label className="grid gap-1 text-xs text-text-2">
                Longitude
                <input
                  type="number"
                  step="0.0001"
                  value={baseConfigForm.lng}
                  onChange={e => setBaseConfigForm(prev => ({ ...prev, lng: Math.max(-180, Math.min(180, parseFloat(e.target.value) || 0)) }))}
                  className="input font-mono tabular-nums"
                />
              </label>
            </div>
            <div className="grid grid-cols-[1fr_96px] gap-2 mb-5">
              <label className="grid gap-1 text-xs text-text-2">
                Sector name
                <input
                  type="text"
                  value={baseConfigForm.name}
                  onChange={e => setBaseConfigForm(prev => ({ ...prev, name: e.target.value }))}
                  className="input"
                />
              </label>
              <label className="grid gap-1 text-xs text-text-2">
                Radius, km
                <input
                  type="number"
                  value={baseConfigForm.radiusKm}
                  onChange={e => setBaseConfigForm(prev => ({ ...prev, radiusKm: Math.max(10, Math.min(500, parseInt(e.target.value) || 75)) }))}
                  className="input font-mono tabular-nums"
                />
              </label>
            </div>

            {geoError && <div className="text-xs text-critical mb-3">{geoError}</div>}

            <div className="flex gap-2">
              <button
                onClick={() => {
                  if (!navigator.geolocation) {
                    setGeoError('Geolocation is not supported by this browser');
                    return;
                  }
                  setGeoLoading(true);
                  setGeoError(null);
                  navigator.geolocation.getCurrentPosition(
                    pos => {
                      const updated = { ...baseConfigForm, lat: pos.coords.latitude, lng: pos.coords.longitude, name: 'Current location' };
                      setBaseConfigForm(updated);
                      setBaseLocation(updated);
                      setGeoLoading(false);
                      setShowBaseConfig(false);
                    },
                    err => {
                      setGeoLoading(false);
                      setGeoError(
                        err.code === err.PERMISSION_DENIED ? 'Location permission denied. Allow it in browser settings and try again.'
                        : err.code === err.POSITION_UNAVAILABLE ? 'Position unavailable. Try again or enter coordinates.'
                        : err.code === err.TIMEOUT ? 'Location request timed out. Try again.'
                        : 'Could not get your location'
                      );
                    },
                    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
                  );
                }}
                disabled={geoLoading}
                className="btn h-10 flex-1"
              >
                {geoLoading ? 'Locating' : 'Use my location'}
              </button>
              <button
                onClick={() => {
                  setBaseLocation(baseConfigForm);
                  setShowBaseConfig(false);
                }}
                className="btn btn-primary h-10 flex-1"
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
