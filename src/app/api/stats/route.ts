import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { alertStats } from '@/lib/alertManager';

// How good are the alerts? Graded from operator acknowledgment reasons.
export async function GET() {
  try {
    const alerts = await prisma.alert.findMany({
      select: { severity: true, ackReason: true, timestamp: true, acknowledgedAt: true },
    });
    return NextResponse.json(alertStats(alerts));
  } catch (error) {
    console.error('GET stats error:', error);
    return NextResponse.json({ error: 'Failed to compute stats' }, { status: 500 });
  }
}
