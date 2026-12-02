'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Asset } from '@/types/tactical';
import { haversineDistance } from '@/lib/threatIntel';
import { getAircraftTypeName } from '@/lib/aircraftTypes';
import { basesFor, nextFlight, launch, stepSortie, etaSeconds, fixAt, Sortie, Airbase } from '@/lib/intercept';
import type { SortieView } from '@/components/TacticalMap';
import { DRONE, INTRUDER, type ScenarioOrders } from '@/lib/scenario';
import { DRILL_POINTS, SCRIPTED, ID_LABEL, idPoints, scramblePoints, type IdCall } from '@/lib/drill';

export interface ResponseEntry {
  at: number;             // wall ms
  scenarioS?: number;     // seconds into the drill, when in the scenario
  trackId?: string;
  text: string;
  tone: 'accent' | 'critical' | 'high' | 'muted';
  points?: number;
}

const TICK_S = 0.5;

/**
 * Operator response: identification calls, alert-fighter sorties, orders to intercepted
 * aircraft, and police notification for drones. In the demo scenario the scripted intruders
 * obey orders and every step is scored; with live traffic the orders are logged only.
 */
export function useResponse(opts: {
  assets: Asset[];
  base: { lat: number; lng: number };
  scenario: boolean;
  running: boolean;
  scenarioClock: () => number;   // seconds into the drill
  perimeterM: number;
  restrictedM: number;
  now: number;                   // render clock, for extrapolating targets
}) {
  const { assets, base, scenario, running, scenarioClock, perimeterM, restrictedM, now } = opts;
  const [sorties, setSorties] = useState<Sortie[]>([]);
  const [orders, setOrders] = useState<ScenarioOrders>({});
  const [ids, setIds] = useState<Record<string, IdCall>>({});
  const [log, setLog] = useState<ResponseEntry[]>([]);
  const scored = useRef(new Set<string>()); // one-time drill events (first ID call, breaches)
  const assetsRef = useRef(assets);
  const sortiesRef = useRef(sorties);
  useEffect(() => { assetsRef.current = assets; }, [assets]);
  useEffect(() => { sortiesRef.current = sorties; }, [sorties]);

  const bases = useMemo(() => basesFor(base), [base]);
  const baseById = useCallback((id: string) => bases.find(b => b.id === id)!, [bases]);
  const rangeM = useCallback((p: { lat: number; lng: number }) => haversineDistance(base.lat, base.lng, p.lat, p.lng), [base]);

  const add = useCallback((e: Omit<ResponseEntry, 'at' | 'scenarioS'>) => {
    const points = scenario ? e.points : undefined;
    setLog(prev => [...prev, { ...e, points: points || undefined, at: Date.now(), scenarioS: scenario ? scenarioClock() : undefined }]);
  }, [scenario, scenarioClock]);

  const reset = useCallback(() => {
    setSorties([]);
    setOrders({});
    setIds({});
    setLog([]);
    scored.current = new Set();
  }, []);

  // Base or source changed: every flight is recalled and the picture starts clean
  useEffect(() => { reset(); }, [base, scenario, reset]);

  // Fly the sorties
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => {
      const now = Date.now();
      const events: Omit<ResponseEntry, 'at' | 'scenarioS'>[] = [];
      const next: Sortie[] = [];
      for (const s of sortiesRef.current) {
        const target = assetsRef.current.find(a => a.id === s.targetId);
        const fix = target ? fixAt(target, now) : null;
        const b = baseById(s.baseId);
        const stepped = stepSortie(s, fix, b, TICK_S);
        let sortie = stepped.sortie;
        const vidNow = stepped.vidNow;

        if (vidNow && target) {
          const type = target.metadata?.aircraftType ? getAircraftTypeName(target.metadata.aircraftType) : 'type not determined';
          const outside = rangeM(target.position) > restrictedM;
          events.push({
            trackId: target.id, tone: 'accent',
            text: `${s.callsign} has eyes on ${target.name}: ${type}${target.metadata?.registration ? `, ${target.metadata.registration}` : ''}`,
            points: SCRIPTED.has(target.id) ? (outside ? DRILL_POINTS.vidOutsideRestricted : DRILL_POINTS.vidInsideRestricted) : 0,
          });
        }
        if (sortie.status === 'escorting' && fix && rangeM(fix) > restrictedM + 5000) {
          sortie = { ...sortie, status: 'rtb' };
          events.push({ trackId: s.targetId, tone: 'muted', text: `${target?.name} clear of restricted airspace, ${s.callsign} returning to base` });
        }
        if (!fix && s.status !== 'rtb' && sortie.status === 'rtb') {
          events.push({ trackId: s.targetId, tone: 'muted', text: `Track lost, ${s.callsign} returning to base` });
        }
        if (sortie.status === 'landed') {
          events.push({ trackId: s.targetId, tone: 'muted', text: `${s.callsign} landed, back on alert at ${b.name}` });
          continue;
        }
        next.push(sortie);
      }
      setSorties(next);
      events.forEach(add);
    }, TICK_S * 1000);
    return () => clearInterval(id);
  }, [running, baseById, rangeM, restrictedM, add]);

  // Drill penalties: a drone over the perimeter, an intruder in restricted airspace before anyone saw it
  useEffect(() => {
    if (!scenario) return;
    for (const a of assets) {
      const r = rangeM(a.position);
      if (a.id === `RID-${DRONE.uasId}` && r < perimeterM && !scored.current.has('drone-breach')) {
        scored.current.add('drone-breach');
        add({ trackId: a.id, tone: 'critical', text: `${a.name} crossed the base perimeter`, points: DRILL_POINTS.droneBreach });
      }
      if (a.id === INTRUDER.hex.toUpperCase() && r < restrictedM && !sortiesRef.current.some(s => s.targetId === a.id && s.vid) && !scored.current.has('intruder-entry')) {
        scored.current.add('intruder-entry');
        add({ trackId: a.id, tone: 'critical', text: `${a.name} entered restricted airspace unidentified`, points: DRILL_POINTS.restrictedEntry });
      }
    }
  }, [assets, scenario, rangeM, perimeterM, restrictedM, add]);

  const identify = useCallback((a: Asset, call: IdCall) => {
    if (ids[a.id] === call) return;
    setIds(prev => ({ ...prev, [a.id]: call }));
    const first = !scored.current.has(`id-${a.id}`);
    scored.current.add(`id-${a.id}`);
    add({ trackId: a.id, tone: 'muted', text: `${a.name} identified as ${ID_LABEL[call].toLowerCase()}`, points: first ? idPoints(a, call) : 0 });
  }, [ids, add]);

  const scramble = useCallback((a: Asset) => {
    const flight = nextFlight(bases, sortiesRef.current);
    if (!flight || sortiesRef.current.some(s => s.targetId === a.id)) return;
    const s = launch(flight.base, flight.callsign, a.id, a.position);
    setSorties(prev => [...prev, s]);
    const eta = Math.round(etaSeconds(flight.base, a.position));
    add({ trackId: a.id, tone: 'accent', text: `${flight.callsign} scrambled from ${flight.base.name}, intercept in ${Math.floor(eta / 60)}:${String(eta % 60).padStart(2, '0')}`, points: scramblePoints(a) });
  }, [bases, add]);

  const order = useCallback((a: Asset, kind: 'escort' | 'divert' | 'rtb') => {
    const s = sortiesRef.current.find(x => x.targetId === a.id);
    if (!s) return;
    if (kind === 'rtb') {
      setSorties(prev => prev.map(x => x.id === s.id ? { ...x, status: 'rtb' } : x));
      add({ trackId: a.id, tone: 'muted', text: `${s.callsign} released, returning to base` });
      return;
    }
    if (!s.vid) return;
    setSorties(prev => prev.map(x => x.id === s.id ? { ...x, status: 'escorting', order: kind } : x));
    if (scenario) setOrders(prev => ({ ...prev, [a.id]: { kind, at: scenarioClock() } }));
    add({
      trackId: a.id, tone: 'accent',
      text: kind === 'escort'
        ? `${s.callsign} escorting ${a.name} out of the area`
        : `${s.callsign} diverting ${a.name} to ${scenario && a.id === INTRUDER.hex.toUpperCase() ? INTRUDER.divertField.name : 'the nearest suitable field'}`,
      points: SCRIPTED.has(a.id) ? DRILL_POINTS.resolved : 0,
    });
  }, [scenario, scenarioClock, add]);

  const notifyPolice = useCallback((a: Asset) => {
    const op = a.metadata?.operatorPosition;
    if (!op || orders[a.id] || log.some(e => e.trackId === a.id && e.text.startsWith('Pilot location sent'))) return;
    if (scenario) setOrders(prev => ({ ...prev, [a.id]: { kind: 'police', at: scenarioClock() } }));
    const early = rangeM(a.position) > perimeterM;
    add({
      trackId: a.id, tone: 'accent',
      text: `Pilot location sent to police: ${op.lat.toFixed(5)}, ${op.lng.toFixed(5)}`,
      points: SCRIPTED.has(a.id) ? DRILL_POINTS.police + (early ? DRILL_POINTS.policeBeforePerimeter : 0) : 0,
    });
  }, [orders, log, scenario, scenarioClock, rangeM, perimeterM, add]);

  // Drone grounded after police reach the pilot (scenario), logged once when the track ends
  useEffect(() => {
    if (!scenario) return;
    for (const [id, o] of Object.entries(orders)) {
      if (o.kind === 'police' && !assets.some(a => a.id === id) && !scored.current.has(`landed-${id}`)) {
        scored.current.add(`landed-${id}`);
        add({ trackId: id, tone: 'accent', text: 'Police reached the pilot, drone landed' });
      }
    }
  }, [assets, orders, scenario, add]);

  const sortieViews: SortieView[] = sorties.map(s => {
    const t = assets.find(a => a.id === s.targetId);
    const fix = t ? fixAt(t, now) : undefined;
    return { ...s, target: fix, etaS: fix && (s.status === 'outbound' || s.status === 'launching') ? etaSeconds(s, fix) : undefined };
  });
  const airbases: (Airbase & { ready: number })[] = bases.slice(0, 2).map(b => ({
    ...b,
    ready: b.flights - sorties.filter(s => s.baseId === b.id).length,
  }));

  return {
    airbases,
    sorties: sortieViews,
    sortieFor: (trackId: string) => sortieViews.find(s => s.targetId === trackId),
    available: nextFlight(bases, sorties),
    orders,
    ids,
    log,
    drillScore: log.reduce((sum, e) => sum + (e.points ?? 0), 0),
    identify,
    scramble,
    order,
    notifyPolice,
    reset,
  };
}
