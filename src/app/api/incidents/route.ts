import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

const SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : undefined);

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const limit = Math.min(200, Math.max(1, parseInt(searchParams.get('limit') || '50', 10) || 50));

  try {
    const incidents = await prisma.incident.findMany({ orderBy: { createdAt: 'desc' }, take: limit });
    return NextResponse.json(incidents);
  } catch (error) {
    console.error('GET incidents error:', error);
    return NextResponse.json({ error: 'Failed to fetch incidents' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }

  const title = str(body.title, 200);
  const severity = str(body.severity, 20);
  if (!title || !severity || !SEVERITIES.has(severity)) {
    return NextResponse.json({ error: 'title and a valid severity are required' }, { status: 400 });
  }

  try {
    const incident = await prisma.incident.create({
      data: {
        title,
        severity,
        description: str(body.description, 2000),
        status: 'open',
        assetIds: str(body.assetIds, 500),
        alertIds: str(body.alertIds, 5000),
        report: str(body.report, 100_000),
      },
    });
    return NextResponse.json(incident);
  } catch (error) {
    console.error('POST incident error:', error);
    return NextResponse.json({ error: 'Failed to create incident' }, { status: 500 });
  }
}
