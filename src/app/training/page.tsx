import type { Metadata } from 'next';
import Trainer from '@/components/Trainer';

export const metadata: Metadata = {
  title: 'Airspace ID trainer · Aviation Defense Dashboard',
  description: 'Classify radar contacts from transponder, flight plan and IFF cues, and scramble interceptors to identify what the cues cannot.',
};

export default function TrainingPage() {
  return <Trainer />;
}
