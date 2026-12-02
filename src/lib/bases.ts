export type Base = { lat: number; lng: number; name: string; radiusKm: number };

export const BASE_PRESETS: Base[] = [
  { lat: 29.4241, lng: -98.4936, name: 'San Antonio, TX · JBSA', radiusKm: 75 },
  { lat: 36.7783, lng: -119.4179, name: 'Fresno, CA · 144th FW', radiusKm: 100 },
  { lat: 36.8219, lng: -76.3043, name: 'Norfolk, VA · NAS', radiusKm: 80 },
  { lat: 49.4369, lng: 7.6005, name: 'Ramstein, DE · AB', radiusKm: 90 },
  { lat: 35.6762, lng: 139.6503, name: 'Yokota, JP · AB', radiusKm: 100 },
  { lat: 25.7959, lng: -80.2870, name: 'Miami, FL · Homestead', radiusKm: 90 },
];
