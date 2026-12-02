import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

const clean = (v: unknown, fallback: string) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : fallback;

export async function PATCH(request: Request) {
  try {
    const { id, operator, reason } = await request.json();
    if (typeof id !== 'string') return NextResponse.json({ error: 'id required' }, { status: 400 });

    const alert = await prisma.alert.update({
      where: { id },
      data: {
        acknowledged: true,
        acknowledgedBy: clean(operator, 'operator'),
        acknowledgedAt: new Date(),
        ackReason: clean(reason, 'Seen'),
      },
    });

    return NextResponse.json(alert);
  } catch (error) {
    console.error('Acknowledge alert error:', error);
    return NextResponse.json({ error: 'Failed to acknowledge alert' }, { status: 500 });
  }
}
