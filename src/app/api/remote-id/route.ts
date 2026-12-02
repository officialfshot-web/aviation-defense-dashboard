import { NextResponse } from 'next/server';
import { parseRemoteId, RemoteIdMessage } from '@/lib/remoteId';

// shortcut: in-memory per server instance; move to Redis/DB before running more than one instance
const latest = new Map<string, RemoteIdMessage>();
const STALE_MS = 30_000;
const MAX_TRACKS = 500;

function prune() {
  const cutoff = Date.now() - STALE_MS;
  for (const [id, msg] of latest) if (msg.timestamp < cutoff) latest.delete(id);
}

export async function GET() {
  prune();
  return NextResponse.json([...latest.values()]);
}

/** Receivers POST one decoded message or an array of them. */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be JSON' }, { status: 400 });
  }
  const items = Array.isArray(body) ? body.slice(0, 100) : [body];
  let accepted = 0;
  for (const item of items) {
    const msg = parseRemoteId(item);
    if (!msg) continue;
    if (!latest.has(msg.uasId) && latest.size >= MAX_TRACKS) continue;
    latest.set(msg.uasId, msg);
    accepted++;
  }
  prune();
  return NextResponse.json({ accepted, rejected: items.length - accepted }, { status: accepted ? 200 : 400 });
}
