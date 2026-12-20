import type { Alert, Asset } from '@/types/tactical';
import { downloadText } from './cot';

// Persistence via Next.js API routes (Prisma + Postgres)

export interface ApiAlert {
  id: string;
  externalId: string | null;
  type: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  timestamp: string;
  acknowledged: boolean;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  ackReason: string | null;
  assetId: string | null;
  geofenceId: string | null;
}

export const ACK_REASONS = ['Known traffic', 'False alarm', 'Investigating', 'Escalated'] as const;

/** Same situation, same key: lets an alert keep its first-seen time and its acknowledgment across polls. */
export const alertKey = (a: Pick<Alert, 'message' | 'severity'>) => `${a.message}-${a.severity}`;

function apiAlertToAlert(a: ApiAlert): Alert {
  return {
    id: a.id,
    type: a.type as Alert['type'],
    severity: a.severity,
    message: a.message,
    timestamp: new Date(a.timestamp).getTime(),
    acknowledged: a.acknowledged,
    acknowledgedBy: a.acknowledgedBy || undefined,
    acknowledgedAt: a.acknowledgedAt ? new Date(a.acknowledgedAt).getTime() : undefined,
    ackReason: a.ackReason || undefined,
    relatedAssetId: a.assetId || undefined,
    relatedGeofenceId: a.geofenceId || undefined,
  };
}

/** null means the database is unavailable (e.g. a serverless deploy without one) */
export async function fetchAlerts(limit = 100): Promise<Alert[] | null> {
  try {
    const response = await fetch(`/api/alerts?limit=${limit}`);
    if (!response.ok) throw new Error('Failed to fetch alerts');
    const data: ApiAlert[] = await response.json();
    return data.map(apiAlertToAlert);
  } catch (error) {
    console.error('fetchAlerts error:', error);
    return null;
  }
}

/** Returns false when the database is unavailable */
export async function syncAlerts(alerts: Alert[]): Promise<boolean> {
  if (alerts.length === 0) return true;
  try {
    const response = await fetch('/api/alerts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(alerts.map(a => ({
        externalId: alertKey(a),
        type: a.type,
        severity: a.severity,
        message: a.message,
        assetId: a.relatedAssetId,
        geofenceId: a.relatedGeofenceId,
      }))),
    });
    if (!response.ok) throw new Error('Failed to sync alerts');
    return true;
  } catch (error) {
    console.error('syncAlerts error:', error);
    return false;
  }
}

export async function acknowledgeAlertBackend(alertId: string, operator: string, reason: string): Promise<boolean> {
  try {
    const response = await fetch('/api/alerts/acknowledge', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: alertId, operator, reason }),
    });
    return response.ok;
  } catch (error) {
    console.error('acknowledgeAlertBackend error:', error);
    return false;
  }
}

export async function clearAcknowledgedAlertsBackend(): Promise<void> {
  try {
    const response = await fetch('/api/alerts/clear', { method: 'DELETE' });
    if (!response.ok) throw new Error('Failed to clear acknowledged alerts');
  } catch (error) {
    console.error('clearAcknowledgedAlertsBackend error:', error);
  }
}

export function buildIncidentReport(alerts: Alert[], assets: Asset[], operator: string, source: 'live' | 'scenario') {
  const tracksOfInterest = assets.filter(a => !a.metadata?.cooperative);
  return {
    generatedAt: new Date().toISOString(),
    operator,
    dataSource: source === 'scenario' ? 'Recorded scenario (not live)' : 'Live ADS-B + Remote ID',
    summary: {
      totalAlerts: alerts.length,
      criticalAlerts: alerts.filter(a => a.severity === 'critical').length,
      openAlerts: alerts.filter(a => !a.acknowledged).length,
      tracks: assets.length,
      tracksOfInterest: tracksOfInterest.length,
    },
    alerts,
    tracksOfInterest,
  };
}

export function downloadIncidentReport(report: object): void {
  downloadText(`incident-report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, JSON.stringify(report, null, 2), 'application/json');
}

/** Saves an incident for one track to the database. Returns the incident id. */
export async function logIncident(asset: Asset, alerts: Alert[], operator: string): Promise<string | null> {
  const related = alerts.filter(a => a.relatedAssetId === asset.id);
  const score = asset.metadata?.threatScore;
  try {
    const res = await fetch('/api/incidents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `${asset.name} · ${asset.metadata?.source ?? 'track'}`,
        description: `Logged by ${operator}. ${score ? `Threat score ${score.total}/100, driven by ${score.primaryFactor}.` : ''}`,
        severity: related.some(a => a.severity === 'critical') ? 'critical' : score?.level ?? 'low',
        assetIds: asset.id,
        alertIds: related.map(a => a.id).join(','),
        report: JSON.stringify({ asset, alerts: related }),
      }),
    });
    if (!res.ok) return null;
    return (await res.json()).id ?? null;
  } catch {
    return null;
  }
}

type AckedAlert = { severity: string; ackReason: string | null; timestamp: Date | string; acknowledgedAt: Date | string | null };

/**
 * Grades the alert rules from operator labels.
 * Precision = escalated / all labelled (known traffic and false alarms count against it).
 */
export function alertStats(alerts: AckedAlert[]) {
  const labelled = alerts.filter(a => a.ackReason && a.ackReason !== 'Investigating');
  const count = (r: string) => labelled.filter(a => a.ackReason === r).length;
  const real = count('Escalated');
  const ackSeconds = alerts
    .filter(a => a.acknowledgedAt)
    .map(a => (new Date(a.acknowledgedAt!).getTime() - new Date(a.timestamp).getTime()) / 1000)
    .sort((x, y) => x - y);
  return {
    total: alerts.length,
    labelled: labelled.length,
    escalated: real,
    falseAlarms: count('False alarm'),
    knownTraffic: count('Known traffic'),
    precision: labelled.length ? real / labelled.length : null,
    medianSecondsToAck: ackSeconds.length ? ackSeconds[Math.floor(ackSeconds.length / 2)] : null,
    bySeverity: Object.fromEntries(['warning', 'critical'].map(s => {
      const l = labelled.filter(a => a.severity === s);
      return [s, { labelled: l.length, precision: l.length ? l.filter(a => a.ackReason === 'Escalated').length / l.length : null }];
    })),
  };
}
