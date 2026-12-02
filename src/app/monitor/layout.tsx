import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Monitor · Aviation Defense',
  description: 'Live air picture for base security: aircraft tracks, geofences, threat scoring and alerts on one map.',
};

export default function MonitorLayout({ children }: { children: React.ReactNode }) {
  return children;
}
