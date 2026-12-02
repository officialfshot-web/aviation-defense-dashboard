'use client';

import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { forward as mgrsForward } from 'mgrs';
import { Asset, Geofence } from '@/types/tactical';
import { PredictedPath } from '@/lib/threatIntel';
import { getAircraftTypeName } from '@/lib/aircraftTypes';
import type { Airbase, Sortie } from '@/lib/intercept';

/** A sortie plus where its target is now, for drawing the intercept route */
export type SortieView = Sortie & { target?: { lat: number; lng: number }; etaS?: number };

// Leaflet draws in raw SVG/HTML strings, so it needs literal colors (mirrors globals.css)
export const MAP_COLORS = {
  critical: '#e5484d',
  high: '#e8913a',
  medium: '#cdb35e',
  low: '#a3a8b0',
  accent: '#5ec2c6',
  text: '#e6e8eb',
  muted: '#6c717a',
  surface: '#15171a',
};

const BASEMAPS: Record<Basemap, { url: string; attribution: string; maxZoom: number; subdomains: string }> = {
  // CARTO dark tiles now watermark "API key required"; Esri's dark canvas is keyless
  dark: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    maxZoom: 16,
    subdomains: 'abc',
  },
  satellite: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; Esri',
    maxZoom: 18,
    subdomains: 'abc',
  },
  street: {
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
    subdomains: 'abc',
  },
  terrain: {
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors, SRTM',
    maxZoom: 17,
    subdomains: 'abc',
  },
};

function latLngToMgrs(lat: number, lng: number): string {
  try {
    return mgrsForward([lng, lat]);
  } catch {
    return '—';
  }
}

export type Basemap = 'dark' | 'satellite' | 'street' | 'terrain';

interface TacticalMapProps {
  assets: Asset[];
  geofences?: Geofence[];
  predictedPaths?: PredictedPath[];
  pois?: { id: string; lat: number; lng: number; label: string }[];
  focusPosition?: { lat: number; lng: number } | null;
  baseLocation?: { lat: number; lng: number; name: string; radiusKm: number };
  basemap?: Basemap;
  aircraftImageMap?: Record<string, string | null>;
  classificationMap?: Record<string, string | null>;
  trackHistory?: Record<string, Array<{ lat: number; lng: number; altitude?: number; timestamp: number }>>;
  showTracks?: boolean;
  showPredictedPaths?: boolean;
  followAssetId?: string | null;
  selectedId?: string | null;
  onAssetClick?: (asset: Asset) => void;
  onMapClick?: (lat: number, lng: number) => void;
  onMapRightClick?: (lat: number, lng: number) => void;
  onPoiClick?: (poi: { id: string; lat: number; lng: number; label: string }) => void;
  airbases?: (Airbase & { ready: number })[];
  sorties?: SortieView[];
}

function baseZoom(radiusKm: number) {
  return Math.max(9, 14 - Math.log2(radiusKm / 5));
}

export default function TacticalMap({ assets, geofences = [], predictedPaths = [], pois = [], focusPosition, baseLocation, basemap = 'dark', aircraftImageMap = {}, classificationMap = {}, trackHistory = {}, showTracks = true, showPredictedPaths = true, followAssetId = null, selectedId = null, onAssetClick, onMapClick, onMapRightClick, onPoiClick, airbases = [], sorties = [] }: TacticalMapProps) {
  const mapContainer = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const assetLayer = useRef<L.LayerGroup | null>(null);
  const operatorLayer = useRef<L.LayerGroup | null>(null);
  const airLayer = useRef<L.LayerGroup | null>(null);
  const geofenceLayer = useRef<L.LayerGroup | null>(null);
  const pathLayer = useRef<L.LayerGroup | null>(null);
  const poiLayer = useRef<L.LayerGroup | null>(null);
  const trackLayer = useRef<L.LayerGroup | null>(null);
  const tileLayer = useRef<L.TileLayer | null>(null);
  // The click handler is bound once at init, so read the latest callback through a ref
  const onMapClickRef = useRef(onMapClick);
  useEffect(() => {
    onMapClickRef.current = onMapClick;
  }, [onMapClick]);
  const [cursor, setCursor] = useState<{ lat: number; lng: number } | null>(null);

  useEffect(() => {
    if (!mapContainer.current || map.current) return;

    const cfg = BASEMAPS[basemap];
    const initialCenter: [number, number] = baseLocation ? [baseLocation.lat, baseLocation.lng] : [29.4241, -98.4936];
    const initialZoom = baseLocation ? baseZoom(baseLocation.radiusKm) : 12;
    map.current = L.map(mapContainer.current, { maxZoom: cfg.maxZoom }).setView(initialCenter, initialZoom);
    tileLayer.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      subdomains: cfg.subdomains,
      maxZoom: cfg.maxZoom,
      maxNativeZoom: cfg.maxZoom,
    }).addTo(map.current);

    map.current.on('mousemove', (e: L.LeafletMouseEvent) => setCursor({ lat: e.latlng.lat, lng: e.latlng.lng }));
    map.current.on('mouseout', () => setCursor(null));
    map.current.on('click', (e: L.LeafletMouseEvent) => onMapClickRef.current?.(e.latlng.lat, e.latlng.lng));

    geofenceLayer.current = L.layerGroup().addTo(map.current);
    trackLayer.current = L.layerGroup().addTo(map.current);
    pathLayer.current = L.layerGroup().addTo(map.current);
    poiLayer.current = L.layerGroup().addTo(map.current);
    operatorLayer.current = L.layerGroup().addTo(map.current);
    airLayer.current = L.layerGroup().addTo(map.current);
    assetLayer.current = L.layerGroup().addTo(map.current);

    return () => {
      map.current?.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    if (!map.current || !focusPosition) return;
    map.current.setView([focusPosition.lat, focusPosition.lng], 14, { animate: true, duration: 1 });
  }, [focusPosition]);

  useEffect(() => {
    if (!map.current || !baseLocation) return;
    map.current.setView([baseLocation.lat, baseLocation.lng], baseZoom(baseLocation.radiusKm), { animate: true, duration: 1 });
  }, [baseLocation]);

  useEffect(() => {
    if (!map.current || !followAssetId) return;
    const asset = assets.find(a => a.id === followAssetId || a.metadata?.icao24 === followAssetId);
    if (!asset) return;
    map.current.panTo([asset.position.lat, asset.position.lng], { animate: true, duration: 0.8 });
  }, [assets, followAssetId]);

  useEffect(() => {
    if (!map.current) return;
    const cfg = BASEMAPS[basemap];
    if (tileLayer.current) map.current.removeLayer(tileLayer.current);
    tileLayer.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      subdomains: cfg.subdomains,
      maxZoom: cfg.maxZoom,
      maxNativeZoom: cfg.maxZoom,
    }).addTo(map.current);
    map.current.setMaxZoom(cfg.maxZoom);
    if (map.current.getZoom() > cfg.maxZoom) map.current.setZoom(cfg.maxZoom);
  }, [basemap]);

  useEffect(() => {
    if (!map.current || !onMapRightClick) return;
    const handler = (e: L.LeafletMouseEvent) => {
      e.originalEvent.preventDefault();
      onMapRightClick(e.latlng.lat, e.latlng.lng);
    };
    map.current.on('contextmenu', handler);
    return () => {
      map.current?.off('contextmenu', handler);
    };
  }, [onMapRightClick]);

  function getAssetMarker(asset: Asset, imageUrl: string | null | undefined, classification: string | null, selected: boolean): L.DivIcon {
    const callsign = asset.metadata?.callsign?.trim() || asset.name;
    const alt = asset.position.altitude ? `${Math.round(asset.position.altitude).toLocaleString('en-US')} m` : '';
    const clsShort = classification ? classification[0].toUpperCase() : '';
    const score = asset.metadata?.threatScore;
    const level = score?.level || 'low';
    const ring = selected ? MAP_COLORS.accent : MAP_COLORS[level];
    const ringWidth = selected || level !== 'low' ? 2 : 1;
    const scoreTag = score && level !== 'low'
      ? `<span style="color:${MAP_COLORS[level]};margin-left:6px;">${score.total}</span>`
      : '';
    const isDrone = asset.metadata?.source === 'Remote ID';
    // Cooperative traffic recedes so tracks of interest read first
    const opacity = asset.metadata?.cooperative && !selected ? 0.55 : 1;
    const inner = isDrone
      ? `<span style="transform:rotate(-45deg);color:${MAP_COLORS.text};font-size:9px;font-weight:600;">UAS</span>`
      : imageUrl
        ? `<img src="${imageUrl}" style="width:100%;height:100%;object-fit:cover;" loading="lazy" onerror="this.style.display='none'" />`
        : `<span style="color:${MAP_COLORS.text};font-size:10px;font-weight:500;">${clsShort || '·'}</span>`;
    const heading = `<div style="position:absolute;left:50%;top:50%;width:0;height:0;transform:rotate(${Math.round(asset.heading || 0)}deg);"><div style="position:absolute;left:-1px;top:-19px;width:2px;height:6px;border-radius:1px;background:${ring};"></div></div>`;
    const shape = isDrone
      ? `width:22px;height:22px;margin:1px;transform:rotate(45deg);border-radius:4px;`
      : `width:24px;height:24px;border-radius:50%;`;

    return L.divIcon({
      className: 'map-icon',
      html: `<div style="display:flex;flex-direction:column;align-items:center;font-family:var(--font-plex-mono),monospace;opacity:${opacity};">
        <div style="position:relative;width:24px;height:24px;">
          <div style="${shape}box-shadow:0 0 0 ${ringWidth}px ${ring};overflow:hidden;background:${MAP_COLORS.surface};display:flex;align-items:center;justify-content:center;">${inner}</div>
          ${heading}
        </div>
        <div style="margin-top:4px;padding:1px 6px;background:rgba(14,15,17,0.85);border-radius:4px;color:${MAP_COLORS.text};font-size:10px;line-height:16px;white-space:nowrap;">${callsign}${alt ? `<span style="color:${MAP_COLORS.low};margin-left:6px;">${alt}</span>` : ''}${scoreTag}</div>
      </div>`,
      iconSize: [24, 44],
      iconAnchor: [12, 12],
      popupAnchor: [0, -12],
    });
  }

  useEffect(() => {
    if (!map.current || !assetLayer.current) return;
    assetLayer.current.clearLayers();

    assets.forEach(asset => {
      const icao24 = asset.metadata?.icao24 || asset.id;
      const imageUrl = aircraftImageMap[icao24];
      const classification = classificationMap[icao24] || asset.metadata?.classification || null;
      const score = asset.metadata?.threatScore;
      const selected = selectedId === asset.id;

      const icon = getAssetMarker(asset, imageUrl, classification, selected);

      const rows: [string, string][] = [
        ['Source', asset.metadata?.source ?? '—'],
        ['Type', asset.metadata?.source === 'Remote ID' ? 'Small UAS' : getAircraftTypeName(asset.metadata?.aircraftType)],
        ['Speed', `${Math.round(asset.speed)} kn`],
        ['Heading', `${Math.round(asset.heading)}°`],
      ];
      if (score) rows.push(['Threat', `${score.total}/100 · ${score.level}`]);

      const interest = asset.metadata?.cooperative ? 0 : 500;
      const marker = L.marker([asset.position.lat, asset.position.lng], { icon, zIndexOffset: selected ? 1000 : interest })
        .bindPopup(popupHtml(asset.name, rows));
      if (onAssetClick) marker.on('click', () => onAssetClick(asset));
      marker.addTo(assetLayer.current!);
    });
  }, [assets, aircraftImageMap, classificationMap, selectedId]);

  useEffect(() => {
    if (!map.current || !trackLayer.current) return;
    trackLayer.current.clearLayers();
    if (!showTracks) return;

    Object.entries(trackHistory).forEach(([icao24, points]) => {
      if (points.length < 2) return;
      L.polyline(points.map(p => [p.lat, p.lng] as L.LatLngExpression), {
        color: MAP_COLORS.accent,
        weight: 2,
        opacity: 0.55,
      }).bindPopup(`Track history · ${icao24}`).addTo(trackLayer.current!);
    });
  }, [trackHistory, showTracks]);

  // Remote ID broadcasts where the pilot stands: draw it and link it to the drone
  useEffect(() => {
    if (!map.current || !operatorLayer.current) return;
    operatorLayer.current.clearLayers();

    assets.forEach(asset => {
      const op = asset.metadata?.operatorPosition;
      if (!op) return;
      L.polyline([[op.lat, op.lng], [asset.position.lat, asset.position.lng]], {
        color: MAP_COLORS.text,
        weight: 1,
        opacity: 0.5,
        dashArray: '1 5',
        interactive: false,
      }).addTo(operatorLayer.current!);
      L.marker([op.lat, op.lng], {
        icon: L.divIcon({
          className: 'map-icon',
          html: `<div style="display:flex;flex-direction:column;align-items:center;font-family:var(--font-plex-mono),monospace;">
            <svg width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="${MAP_COLORS.surface}" stroke="${MAP_COLORS.text}" stroke-width="1.5"/><circle cx="8" cy="8" r="2" fill="${MAP_COLORS.text}"/></svg>
            <div style="margin-top:2px;padding:0 6px;background:rgba(14,15,17,0.85);border-radius:4px;color:${MAP_COLORS.low};font-size:10px;line-height:16px;white-space:nowrap;">Pilot</div>
          </div>`,
          iconSize: [16, 34],
          iconAnchor: [8, 8],
        }),
      }).bindPopup(popupHtml('Remote ID operator', [
        ['Drone', asset.name],
        ['Operator ID', asset.metadata?.operatorId ?? 'not broadcast'],
        ['Position', `${op.lat.toFixed(5)}, ${op.lng.toFixed(5)}`],
      ])).addTo(operatorLayer.current!);
    });
  }, [assets]);

  // Alert bases and the simulated fighters flying from them
  useEffect(() => {
    if (!map.current || !airLayer.current) return;
    airLayer.current.clearLayers();
    const chip = (text: string, color: string) =>
      `<div style="margin-top:2px;padding:0 6px;background:rgba(14,15,17,0.88);border-radius:4px;color:${color};font-size:10px;line-height:16px;white-space:nowrap;font-family:var(--font-plex-mono),monospace;">${text}</div>`;

    airbases.forEach(b => {
      L.marker([b.lat, b.lng], {
        zIndexOffset: 600,
        icon: L.divIcon({
          className: 'map-icon',
          html: `<div style="display:flex;flex-direction:column;align-items:center;">
            <svg width="22" height="22" viewBox="0 0 22 22"><rect x="1" y="1" width="20" height="20" rx="5" fill="${MAP_COLORS.surface}" stroke="${MAP_COLORS.accent}" stroke-width="1.5"/><path d="M7 16 L15 6 M9.5 17 L17.5 7" stroke="${MAP_COLORS.text}" stroke-width="1.5" stroke-linecap="round"/></svg>
            ${chip(`${b.icao} · ${b.ready} on alert`, b.ready ? MAP_COLORS.accent : MAP_COLORS.low)}
          </div>`,
          iconSize: [22, 40],
          iconAnchor: [11, 11],
        }),
      }).bindPopup(popupHtml(b.name, [
        ['ICAO', b.icao],
        ...(b.unit ? [['Unit', b.unit] as [string, string]] : []),
        ['Alert flights', `${b.ready} of ${b.flights} ready`],
        ['Jets', 'Simulated'],
      ])).addTo(airLayer.current!);
    });

    sorties.forEach(s => {
      if (s.status === 'landed') return;
      if (s.target && (s.status === 'outbound' || s.status === 'launching')) {
        L.polyline([[s.lat, s.lng], [s.target.lat, s.target.lng]], {
          color: MAP_COLORS.accent, weight: 1.5, opacity: 0.8, dashArray: '4 6', interactive: false,
        }).addTo(airLayer.current!);
      }
      const status = s.status === 'launching' ? 'launching'
        : s.status === 'outbound' ? (s.etaS !== undefined ? `intercept ${Math.floor(s.etaS / 60)}:${String(Math.round(s.etaS % 60)).padStart(2, '0')}` : 'outbound')
        : s.status === 'on-station' ? 'on station'
        : s.status === 'escorting' ? (s.order === 'divert' ? 'diverting' : 'escorting')
        : 'returning';
      const jet = `<svg width="22" height="22" viewBox="-11 -11 22 22" style="transform:rotate(${Math.round(s.heading)}deg)">
        <path d="M0 -10 L1.6 -3 L9 2 L9 4 L1.6 2 L1.2 7 L4 9 L4 10 L0 9 L-4 10 L-4 9 L-1.2 7 L-1.6 2 L-9 4 L-9 2 L-1.6 -3 Z" fill="${MAP_COLORS.accent}" stroke="${MAP_COLORS.surface}" stroke-width="0.8"/>
      </svg>`;
      const marker = L.marker([s.lat, s.lng], {
        zIndexOffset: 1200,
        icon: L.divIcon({
          className: 'map-icon',
          html: `<div style="display:flex;flex-direction:column;align-items:center;">${jet}${chip(`${s.callsign} · ${status}`, MAP_COLORS.accent)}</div>`,
          iconSize: [22, 40],
          iconAnchor: [11, 11],
        }),
      });
      const target = assets.find(a => a.id === s.targetId);
      if (target && onAssetClick) marker.on('click', () => onAssetClick(target));
      marker.addTo(airLayer.current!);
    });
  }, [airbases, sorties]);

  useEffect(() => {
    if (!map.current || !geofenceLayer.current) return;
    geofenceLayer.current.clearLayers();

    if (baseLocation) {
      L.marker([baseLocation.lat, baseLocation.lng], {
        icon: L.divIcon({
          className: 'map-icon',
          html: `<svg width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" fill="none" stroke="${MAP_COLORS.text}" stroke-width="1.5"/><circle cx="10" cy="10" r="2" fill="${MAP_COLORS.text}"/></svg>`,
          iconSize: [20, 20],
          iconAnchor: [10, 10],
        }),
      }).bindPopup(popupHtml(baseLocation.name, [
        ['Lat', baseLocation.lat.toFixed(4)],
        ['Lng', baseLocation.lng.toFixed(4)],
      ])).addTo(geofenceLayer.current!);
    }

    geofences.forEach(geofence => {
      if (geofence.type !== 'circle' || !geofence.radius) return;
      const center = geofence.coordinates[0];
      const isPerimeter = geofence.id.startsWith('base-inner-');
      const isRestricted = geofence.id.startsWith('base-outer-');
      const color = isPerimeter ? MAP_COLORS.critical : MAP_COLORS.high;

      L.circle([center[1], center[0]], {
        radius: geofence.radius,
        color,
        weight: isPerimeter ? 2 : 1.5,
        opacity: isPerimeter ? 0.9 : 0.7,
        fillColor: color,
        fillOpacity: isPerimeter ? 0.08 : 0.04,
        dashArray: isRestricted ? '6 6' : undefined,
      }).bindPopup(popupHtml(geofence.name, [['Radius', `${(geofence.radius / 1000).toFixed(1)} km`]]))
        .addTo(geofenceLayer.current!);

      const labelLat = center[1] + geofence.radius / 111000;
      L.marker([labelLat, center[0]], {
        interactive: false,
        icon: L.divIcon({
          className: 'map-icon',
          html: `<div style="transform:translate(-50%,-100%);display:inline-block;padding:0 4px;color:${color};font-size:10px;font-weight:500;white-space:nowrap;text-shadow:0 0 3px #0e0f11,0 0 3px #0e0f11;">${geofence.name}</div>`,
          iconSize: [0, 0],
          iconAnchor: [0, 0],
        }),
      }).addTo(geofenceLayer.current!);
    });
  }, [geofences, baseLocation]);

  useEffect(() => {
    if (!map.current || !pathLayer.current) return;
    pathLayer.current.clearLayers();
    if (!showPredictedPaths) return;

    predictedPaths.forEach(path => {
      const points = path.positions.map(p => [p.lat, p.lng] as L.LatLngExpression);
      if (points.length < 2) return;
      L.polyline(points, {
        color: MAP_COLORS.text,
        weight: 1.5,
        opacity: 0.35,
        dashArray: '2 6',
      }).bindPopup(`Predicted path · ${path.assetId}`).addTo(pathLayer.current!);
    });
  }, [predictedPaths, showPredictedPaths]);

  useEffect(() => {
    if (!map.current || !poiLayer.current) return;
    poiLayer.current.clearLayers();

    pois.forEach(poi => {
      const marker = L.marker([poi.lat, poi.lng], {
        icon: L.divIcon({
          className: 'map-icon',
          html: `<svg width="16" height="16" viewBox="0 0 16 16"><path d="M8 1 L15 8 L8 15 L1 8 Z" fill="${MAP_COLORS.surface}" stroke="${MAP_COLORS.text}" stroke-width="1.5"/></svg>`,
          iconSize: [16, 16],
          iconAnchor: [8, 8],
        }),
      }).bindPopup(popupHtml(poi.label, [['Lat', poi.lat.toFixed(4)], ['Lng', poi.lng.toFixed(4)]]));
      if (onPoiClick) marker.on('click', () => onPoiClick(poi));
      marker.addTo(poiLayer.current!);
    });
  }, [pois]);

  return (
    <div className="absolute inset-0 z-0">
      <div ref={mapContainer} className={`absolute inset-0 ${basemap === 'dark' ? 'basemap-dark' : ''}`} />

      <div className="hidden xl:flex absolute bottom-4 left-1/2 -translate-x-1/2 z-[400] items-center gap-4 h-8 px-4 panel rounded-lg font-mono text-[11px] tabular-nums text-text-2 pointer-events-none">
        {cursor ? (
          <>
            <span><span className="text-text-3">Lat</span> {cursor.lat.toFixed(5)}</span>
            <span><span className="text-text-3">Lng</span> {cursor.lng.toFixed(5)}</span>
            <span><span className="text-text-3">MGRS</span> {latLngToMgrs(cursor.lat, cursor.lng)}</span>
          </>
        ) : (
          <span className="text-text-3">Hover the map for coordinates</span>
        )}
      </div>
    </div>
  );
}

function popupHtml(title: string, rows: [string, string][]) {
  return `<div style="font-weight:500;margin-bottom:4px;">${title}</div>${rows
    .map(([k, v]) => `<div style="display:flex;justify-content:space-between;gap:16px;"><span style="color:${MAP_COLORS.muted};">${k}</span><span style="font-family:var(--font-plex-mono),monospace;">${v}</span></div>`)
    .join('')}`;
}
