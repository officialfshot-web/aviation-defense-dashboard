'use client';

import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { MAP_COLORS } from '@/components/TacticalMap';
import { offset } from '@/lib/geo';
import { GAME, isActive, type GameState } from '@/lib/game';
import type { TargetFix } from '@/lib/intercept';

export interface TrafficDot extends TargetFix { id: string; name: string; altFt?: number }

const DARK_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';
const KTS_TO_MS = 0.514444;

const label = (text: string, color: string, extra = '') =>
  `<div style="margin-top:2px;padding:0 6px;background:rgba(14,15,17,0.88);border-radius:4px;color:${color};font-size:10px;line-height:16px;white-space:nowrap;font-family:var(--font-plex-mono),monospace;${extra}">${text}</div>`;

export default function GameMap({ game, traffic, selectedId, onSelect }: {
  game: GameState;
  traffic: TrafficDot[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const zones = useRef<L.LayerGroup | null>(null);
  const dyn = useRef<L.LayerGroup | null>(null);
  const onSelectRef = useRef(onSelect);
  useEffect(() => { onSelectRef.current = onSelect; }, [onSelect]);

  // Map, fitted to the spawn ring around the base
  useEffect(() => {
    if (!el.current || map.current) return;
    map.current = L.map(el.current, { zoomControl: false, attributionControl: true, maxZoom: 16 });
    L.tileLayer(DARK_TILES, { attribution: '&copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors', maxZoom: 16 }).addTo(map.current);
    L.control.zoom({ position: 'bottomright' }).addTo(map.current);
    zones.current = L.layerGroup().addTo(map.current);
    dyn.current = L.layerGroup().addTo(map.current);
    map.current.on('click', () => onSelectRef.current(null));
    return () => { map.current?.remove(); map.current = null; };
  }, []);

  // Base, perimeter, jammer range and the fighter base: redrawn only when the base changes
  useEffect(() => {
    if (!map.current || !zones.current) return;
    const { base, airbase } = game;
    zones.current.clearLayers();
    const ne = offset(base.lat, base.lng, 45, 46000);
    const sw = offset(base.lat, base.lng, 225, 46000);
    map.current.fitBounds([[sw.lat, sw.lng], [ne.lat, ne.lng]]);

    L.circle([base.lat, base.lng], { radius: GAME.jammerRangeM, color: MAP_COLORS.accent, weight: 1, opacity: 0.5, dashArray: '3 7', fill: false, interactive: false }).addTo(zones.current);
    L.circle([base.lat, base.lng], { radius: GAME.perimeterM, color: MAP_COLORS.critical, weight: 2, opacity: 0.9, fillColor: MAP_COLORS.critical, fillOpacity: 0.1, interactive: false }).addTo(zones.current);
    L.marker([base.lat, base.lng], {
      interactive: false,
      icon: L.divIcon({
        className: 'map-icon',
        html: `<div style="display:flex;flex-direction:column;align-items:center;"><svg width="22" height="22" viewBox="0 0 22 22"><circle cx="11" cy="11" r="9" fill="${MAP_COLORS.surface}" stroke="${MAP_COLORS.text}" stroke-width="1.5"/><circle cx="11" cy="11" r="3.5" fill="${MAP_COLORS.text}"/></svg>${label('BASE', MAP_COLORS.text)}</div>`,
        iconSize: [22, 40], iconAnchor: [11, 11],
      }),
    }).addTo(zones.current);
    L.marker([airbase.lat, airbase.lng], {
      interactive: false,
      icon: L.divIcon({
        className: 'map-icon',
        html: `<div style="display:flex;flex-direction:column;align-items:center;"><svg width="22" height="22" viewBox="0 0 22 22"><rect x="1" y="1" width="20" height="20" rx="5" fill="${MAP_COLORS.surface}" stroke="${MAP_COLORS.accent}" stroke-width="1.5"/><path d="M7 16 L15 6 M9.5 17 L17.5 7" stroke="${MAP_COLORS.text}" stroke-width="1.5" stroke-linecap="round"/></svg>${label(airbase.icao, MAP_COLORS.accent)}</div>`,
        iconSize: [22, 40], iconAnchor: [11, 11],
      }),
    }).addTo(zones.current);
  }, [game.base, game.airbase]); // eslint-disable-line react-hooks/exhaustive-deps

  // Everything that moves
  useEffect(() => {
    if (!map.current || !dyn.current) return;
    const layer = dyn.current;
    layer.clearLayers();
    const pick = (id: string) => (e: L.LeafletMouseEvent) => { L.DomEvent.stopPropagation(e); onSelectRef.current(id); };

    // Live traffic: background, dim, but selectable (scrambling on it is a mistake)
    for (const a of traffic) {
      const sel = a.id === selectedId;
      L.marker([a.lat, a.lng], {
        icon: L.divIcon({
          className: 'map-icon',
          html: `<div style="display:flex;flex-direction:column;align-items:center;opacity:${sel ? 1 : 0.5};">
            <svg width="12" height="12" viewBox="-6 -6 12 12" style="transform:rotate(${Math.round(a.heading)}deg)"><path d="M0 -5 L4 4 L0 2 L-4 4 Z" fill="${MAP_COLORS.low}"/></svg>
            ${label(a.name, MAP_COLORS.low)}
          </div>`,
          iconSize: [12, 30], iconAnchor: [6, 6],
        }),
      }).on('click', pick(a.id)).addTo(layer);
    }

    // Threats: amber until handled, with a one-minute projected path while inbound
    for (const th of game.threats) {
      const active = isActive(th);
      const sel = th.id === selectedId;
      const handled = th.status === 'escorted' || th.status === 'forced-down';
      const color = !active ? MAP_COLORS.low : handled ? MAP_COLORS.low : th.status === 'shadowed' ? MAP_COLORS.accent : MAP_COLORS.high;
      if (th.status === 'inbound') {
        const ahead = offset(th.lat, th.lng, th.heading, th.speedKts * KTS_TO_MS * GAME.timeScale * 30);
        L.polyline([[th.lat, th.lng], [ahead.lat, ahead.lng]], { color: MAP_COLORS.high, weight: 1.5, opacity: 0.5, dashArray: '2 6', interactive: false }).addTo(layer);
      }
      const shape = th.kind === 'drone'
        ? `<rect x="-4" y="-4" width="8" height="8" rx="1.5" fill="${color}"/>`
        : `<path d="M0 -7 L7 0 L0 7 L-7 0 Z" fill="${color}"/>`;
      const fade = active ? 1 : Math.max(0, 1 - (game.t - (th.endedAt ?? game.t)) / 2);
      const status = th.status === 'jammed' ? 'downed' : th.status === 'impact' ? 'hit base' : th.status === 'shadowed' ? 'intercepted' : handled ? (th.status === 'escorted' ? 'escorted' : 'forced down') : `${Math.round(th.altFt / 100) * 100} ft`;
      L.marker([th.lat, th.lng], {
        zIndexOffset: sel ? 2000 : 1000,
        icon: L.divIcon({
          className: 'map-icon',
          html: `<div style="display:flex;flex-direction:column;align-items:center;opacity:${fade};">
            <svg width="20" height="20" viewBox="-10 -10 20 20" style="overflow:visible">${sel ? `<circle r="10" fill="none" stroke="${MAP_COLORS.text}" stroke-width="1.5"/>` : ''}${shape}</svg>
            ${label(`${th.name} · ${status}`, color)}
          </div>`,
          iconSize: [20, 38], iconAnchor: [10, 10],
        }),
      }).on('click', pick(th.id)).addTo(layer);
    }

    // Fighters
    for (const s of game.sorties) {
      const target = game.threats.find(t => t.id === s.targetId) ?? traffic.find(t => t.id === s.targetId);
      if (target && (s.status === 'outbound' || s.status === 'launching')) {
        L.polyline([[s.lat, s.lng], [target.lat, target.lng]], { color: MAP_COLORS.accent, weight: 1.5, opacity: 0.8, dashArray: '4 6', interactive: false }).addTo(layer);
      }
      const status = s.status === 'launching' ? 'launching' : s.status === 'outbound' ? 'intercepting' : s.status === 'rtb' ? 'returning' : 'on station';
      L.marker([s.lat, s.lng], {
        zIndexOffset: 3000,
        icon: L.divIcon({
          className: 'map-icon',
          html: `<div style="display:flex;flex-direction:column;align-items:center;">
            <svg width="24" height="24" viewBox="-11 -11 22 22" style="transform:rotate(${Math.round(s.heading)}deg)"><path d="M0 -10 L1.6 -3 L9 2 L9 4 L1.6 2 L1.2 7 L4 9 L4 10 L0 9 L-4 10 L-4 9 L-1.2 7 L-1.6 2 L-9 4 L-9 2 L-1.6 -3 Z" fill="${MAP_COLORS.accent}" stroke="${MAP_COLORS.surface}" stroke-width="0.8"/></svg>
            ${label(`${s.callsign} · ${status}`, MAP_COLORS.accent)}
          </div>`,
          iconSize: [24, 42], iconAnchor: [12, 12],
        }),
      }).addTo(layer);
    }

    // Jammer bursts: a ring that expands and fades
    for (const b of game.bursts) {
      const age = Math.min(1, (game.t - b.t) / 1.5);
      L.circle([b.lat, b.lng], { radius: GAME.jamRadiusM * (0.4 + age * 0.6), color: MAP_COLORS.accent, weight: 2, opacity: 1 - age, fillColor: MAP_COLORS.accent, fillOpacity: 0.25 * (1 - age), interactive: false }).addTo(layer);
    }
  }, [game, traffic, selectedId]);

  return <div ref={el} className="absolute inset-0 basemap-dark" />;
}
