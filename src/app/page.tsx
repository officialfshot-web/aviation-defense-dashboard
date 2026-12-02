import type { Metadata } from 'next';
import Game from '@/components/Game';

export const metadata: Metadata = {
  title: 'Hold the base · Aviation Defense',
  description: 'A base defense game on a live map: scramble fighters from real air bases against rogue aircraft, jam drone swarms, and leave real air traffic alone.',
};

export default function Home() {
  return <Game />;
}
