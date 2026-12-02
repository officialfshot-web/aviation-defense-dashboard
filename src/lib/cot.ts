import type { Asset } from '@/types/tactical';

/** Cursor-on-Target type codes (MIL-STD-2525 derived). No IFF here, so nothing is ever marked friend or hostile. */
export function cotType(asset: Asset): string {
  if (asset.metadata?.source === 'Remote ID') return 'a-u-A-M-F-Q'; // unknown, air, UAV
  if (asset.metadata?.cooperative) return 'a-n-A-C';               // neutral, air, civil
  return 'a-u-A';                                                   // unknown, air
}

const esc = (s: string) => s.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]!));

/** One CoT 2.0 event, importable into ATAK/WinTAK or sendable to a TAK Server. */
export function assetToCot(asset: Asset, now = Date.now(), staleSeconds = 60): string {
  const time = new Date(now).toISOString();
  const stale = new Date(now + staleSeconds * 1000).toISOString();
  const m = asset.metadata ?? {};
  const remarks = [
    `Source: ${m.source ?? 'unknown'}`,
    m.squawk ? `Squawk ${m.squawk}` : null,
    m.threatScore ? `Threat score ${m.threatScore.total}/100 (${m.threatScore.level}), driven by ${m.threatScore.primaryFactor}` : null,
    m.operatorPosition ? `Operator at ${m.operatorPosition.lat.toFixed(5)}, ${m.operatorPosition.lng.toFixed(5)}` : null,
  ].filter(Boolean).join('. ');

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<event version="2.0" uid="cuas-${esc(asset.id)}" type="${cotType(asset)}" how="m-g" time="${time}" start="${time}" stale="${stale}">
  <point lat="${asset.position.lat.toFixed(6)}" lon="${asset.position.lng.toFixed(6)}" hae="${Math.round(asset.position.altitude ?? 0)}" ce="9999999.0" le="9999999.0"/>
  <detail>
    <contact callsign="${esc(asset.name)}"/>
    <track course="${asset.heading.toFixed(1)}" speed="${(asset.speed * 0.514444).toFixed(1)}"/>
    <remarks>${esc(remarks)}</remarks>
  </detail>
</event>`;
}

export function downloadText(filename: string, text: string, type = 'application/xml') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
