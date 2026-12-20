import { NextRequest, NextResponse } from 'next/server';
import { classifyAircraftByMetadata } from '@/lib/classifier';

const USER_AGENT = 'TacticalDashboard/1.0 (research; contact@example.com)';

async function fetchAdsbDb(icao24: string) {
  try {
    const res = await fetch(`https://api.adsbdb.com/v0/aircraft/${icao24.toLowerCase()}`, {
      headers: { 'User-Agent': USER_AGENT },
      next: { revalidate: 86400 },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.response?.aircraft ?? null;
  } catch {
    return null;
  }
}

async function fetchWikipediaPageImage(title: string) {
  try {
    const searchParams = new URLSearchParams({
      action: 'query',
      format: 'json',
      origin: '*',
      prop: 'pageimages',
      redirects: '1',
      titles: title,
      pithumbsize: '400',
    });
    const res = await fetch(`https://en.wikipedia.org/w/api.php?${searchParams.toString()}`, {
      headers: { 'User-Agent': USER_AGENT },
      next: { revalidate: 86400 },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const pages = data?.query?.pages;
    if (!pages) return null;
    const first = Object.values(pages)[0] as { thumbnail?: { source?: string } } | undefined;
    return first?.thumbnail?.source || null;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const icao24 = searchParams.get('icao24');
  if (!icao24) {
    return NextResponse.json({ error: 'icao24 required' }, { status: 400 });
  }

  const adsb = await fetchAdsbDb(icao24);
  const type: string | null = adsb?.type || adsb?.icao_type || null;
  const registration: string | null = adsb?.registration || null;
  const operator: string | null = adsb?.registered_owner || null;

  const classification = classifyAircraftByMetadata(type, operator, null);

  // Real photo of this airframe first, then the type's Wikipedia photo
  let imageUrl: string | null = adsb?.url_photo_thumbnail || adsb?.url_photo || null;
  let photoNote = 'Photo of this aircraft · ADSBDB';
  if (!imageUrl && type) {
    const name = [adsb?.manufacturer, type].filter(Boolean).join(' ');
    imageUrl = await fetchWikipediaPageImage(name) || await fetchWikipediaPageImage(type);
    photoNote = 'Photo · Wikipedia, same type, not this airframe';
  }

  const response = NextResponse.json({
    icao24: icao24.toUpperCase(),
    type,
    registration,
    operator,
    classification,
    imageUrl,
    photoNote,
    source: 'ADSBDB + Wikipedia',
  });
  response.headers.set('Cache-Control', 'public, max-age=86400, s-maxage=86400');
  return response;
}
