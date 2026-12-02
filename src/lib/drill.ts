import type { Asset } from '@/types/tactical';
import { DRONE_TRACK_ID, INTRUDER_TRACK_ID } from './scenario';

/**
 * Scoring for the demo scenario drill. Only tracks with a known truth are scored: the two
 * scripted intruders, and cooperative traffic (which ATC already knows).
 */
export type IdCall = 'civilian' | 'friendly' | 'unknown';

export const ID_LABEL: Record<IdCall, string> = { civilian: 'Civilian', friendly: 'Friendly', unknown: 'Unidentified' };

export const DRILL_POINTS = {
  correctId: 100,
  wrongId: -100,
  scramble: 50,
  wastedScramble: -100,
  vidOutsideRestricted: 200,
  vidInsideRestricted: 100,
  resolved: 150,
  police: 150,
  policeBeforePerimeter: 100,
  restrictedEntry: -150,
  droneBreach: -300,
};

/** Best possible drill score: both intruders handled perfectly. */
export const DRILL_MAX =
  DRILL_POINTS.correctId * 2 + DRILL_POINTS.scramble + DRILL_POINTS.vidOutsideRestricted + DRILL_POINTS.resolved +
  DRILL_POINTS.police + DRILL_POINTS.policeBeforePerimeter;

export const SCRIPTED = new Set([INTRUDER_TRACK_ID, DRONE_TRACK_ID]);

export function truthFor(a: Asset): IdCall | null {
  if (SCRIPTED.has(a.id)) return 'unknown';
  if (a.metadata?.cooperative) return a.metadata.classification === 'military' ? 'friendly' : 'civilian';
  return null; // recorded non-cooperative traffic: no ground truth, not scored
}

export function idPoints(a: Asset, call: IdCall): number {
  const truth = truthFor(a);
  if (!truth) return 0;
  return call === truth ? DRILL_POINTS.correctId : DRILL_POINTS.wrongId;
}

export function scramblePoints(a: Asset): number {
  const truth = truthFor(a);
  if (truth === 'civilian' || truth === 'friendly') return DRILL_POINTS.wastedScramble;
  return SCRIPTED.has(a.id) ? DRILL_POINTS.scramble : 0;
}
