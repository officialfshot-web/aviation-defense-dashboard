import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

const SEVERITIES = new Set(['info', 'warning', 'critical']);
const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : undefined);

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const limit = Math.min(500, Math.max(1, parseInt(searchParams.get('limit') || '100', 10) || 100));

  try {
    const alerts = await prisma.alert.findMany({ orderBy: { timestamp: 'desc' }, take: limit });
    return NextResponse.json(alerts);
  } catch (error) {
    console.error('GET alerts error:', error);
    return NextResponse.json({ error: 'Failed to fetch alerts' }, { status: 500 });
  }
}

/**
 * Upserts by externalId (message + severity). An existing alert keeps its first-seen
 * timestamp and acknowledgment, so a situation that persists across polls stays one alert.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const alerts = (Array.isArray(body) ? body : [body]).slice(0, 500);

    const valid = alerts.flatMap(a => {
      const externalId = str(a?.externalId, 300);
      const message = str(a?.message, 300);
      if (!externalId || !message || !SEVERITIES.has(a?.severity)) return [];
      return [{
        externalId,
        message,
        severity: a.severity as string,
        type: str(a.type, 40) ?? 'threat',
        assetId: str(a.assetId, 80),
        geofenceId: str(a.geofenceId, 120),
      }];
    });

    const saved = await prisma.$transaction(
      valid.map(a => prisma.alert.upsert({ where: { externalId: a.externalId }, update: {}, create: a }))
    );
    return NextResponse.json(saved);
  } catch (error) {
    console.error('POST alerts error:', error);
    return NextResponse.json({ error: 'Failed to save alerts' }, { status: 500 });
  }
}
