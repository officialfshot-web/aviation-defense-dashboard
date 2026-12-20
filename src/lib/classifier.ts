export type AircraftClassification = 'helicopter' | 'military' | 'cargo' | 'commercial' | 'general_aviation' | 'unknown';

// Type: ICAO designator from ADS-B ("H60", "C172") or a full name from ADSBDB ("C-130J-30 Hercules").
// Whole-word matches only, so "C17" never matches "C172" and "raf" never matches "aircraft".
const HELICOPTER_TYPE = /\b(?:U?H-?60|MH-?60|S-?70|C?H-?47|A?H-?64|UH-?1|V-?22|R22|R44|R66|AS3\d\d|AS50|AS55|AS65|EC\d\d\d?|H1[2-7][05]|H225|B06|B407|B412|B429|S-?76|S-?92|A1\d9|AW\d{3}|BK17|B105|MD5\d\d?|NH90|EH10|MI-?\d+|KA-?32|HELICOPTER|ROTORCRAFT)\b/i;
const MILITARY_TYPE = /\b(?:F-?(?:15|16|18|22|35)|C-?(?:130|17|5M?)|C30J|KC-?(?:135|46|10)|K35R|T-?(?:38|6|1)|TEX2|A-?10|B-?(?:52|1|2)|E-?3|P-?8|U-?2)[A-Z]?\b/i;
const GA_TYPE = /\b(?:C1[5-9]\d|C2[01]\d|C208|C25[A-CM]|C5[0-6]\d|C68A|C700|PA-?\d\d|P28[ABRT]|SR2[02]|BE\d\d[A-Z]?|B58T|DA[24]\d|M20[A-Z]?|PC12|CL[36]\d|H25B|GLF\d|GL[5-7]T|E55P|CESSNA|BEECH\w*|PIPER|CIRRUS|GULFSTREAM|LEARJET|BOMBARDIER)\b/i;
const AIRLINER_TYPE = /\b(?:A3\d\d|A2\dN|B7\d\d|B[37]\dM|E1\d\d|E\d5[LS]|CRJ\d|BCS\d)\b/i;

const MILITARY_OPERATOR = /\b(?:air force|army|navy|marines?|coast guard|national guard|usaf|usn|usmc|raf|rcaf|raaf|nato|department of (?:defense|homeland security))\b/i;
const CARGO_OPERATOR = /\b(?:ups|united parcel|fedex|federal express|dhl|amazon|atlas air|kalitta|polar air|cargo|freight|martinaire)\b/i;
const AIRLINE_OPERATOR = /\b(?:airlines?|airways|air lines)\b/i;

// Callsigns compared by their letter prefix only ("RCH123" -> "RCH")
const MILITARY_CALLSIGN = new Set(['RCH', 'HOOK', 'CNV', 'BOBBY', 'TREK', 'VALOR', 'RODD', 'PAT', 'KING', 'SAM', 'AMC', 'AF', 'MARINE', 'NAVY', 'ARMY']);
const CARGO_CALLSIGN = new Set(['UPS', 'FDX', 'DHL', 'AMZN', 'GTI', 'CKS', 'PAC', 'ABX', 'SWQ', 'MRA', 'EAT']);
const AIRLINE_CALLSIGN = new Set(['AAL', 'DAL', 'UAL', 'SWA', 'ASA', 'JBU', 'FFT', 'NKS', 'SKW', 'ENY', 'RPA', 'AWI', 'GJS']);

export function classifyAircraftByMetadata(
  type: string | null | undefined,
  operator: string | null | undefined,
  callsign: string | null | undefined
): AircraftClassification {
  const t = type || '';
  const op = operator || '';
  const prefix = (callsign || '').trim().toUpperCase().match(/^[A-Z]+/)?.[0] ?? '';

  if (HELICOPTER_TYPE.test(t)) return 'helicopter';
  if (MILITARY_OPERATOR.test(op) || MILITARY_CALLSIGN.has(prefix) || MILITARY_TYPE.test(t)) return 'military';
  if (CARGO_OPERATOR.test(op) || CARGO_CALLSIGN.has(prefix)) return 'cargo';
  if (AIRLINE_OPERATOR.test(op) || AIRLINE_CALLSIGN.has(prefix)) return 'commercial';
  if (GA_TYPE.test(t)) return 'general_aviation';
  if (AIRLINER_TYPE.test(t)) return 'commercial';
  return 'unknown';
}
