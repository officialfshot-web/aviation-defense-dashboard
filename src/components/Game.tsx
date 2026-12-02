'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import {
  newGame, step, scramble, order, jam, readyFlights, timeToBase, isActive, rangeM, GAME,
  type GameState, type Threat, type ActionResult,
} from '@/lib/game';
import { basesFor, fixAt, type TargetFix } from '@/lib/intercept';
import { fetchRealAircraft, aircraftToAssets } from '@/lib/realtime';
import { BASE_PRESETS, type Base } from '@/lib/bases';
import type { Asset } from '@/types/tactical';
import type { TrafficDot } from '@/components/GameMap';

const GameMap = dynamic(() => import('@/components/GameMap'), { ssr: false });

const TICK = 0.1;
const BEST_KEY = 'cuas.best';
const fmt = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;

function cue(th: Threat): string {
  if (th.kind === 'drone') return 'Small drone · no transponder';
  if (th.squawk === '7600') return 'Squawk 7600 · radio failure';
  if (th.squawk === '1200') return 'Squawk 1200 · VFR, no flight plan';
  return 'Transponder off';
}

function ThreatIcon({ kind, color }: { kind: Threat['kind']; color: string }) {
  return (
    <svg width="12" height="12" viewBox="-6 -6 12 12" aria-hidden>
      {kind === 'drone' ? <rect x="-3.5" y="-3.5" width="7" height="7" rx="1.5" fill={color} /> : <path d="M0 -5.5 L5.5 0 L0 5.5 L-5.5 0 Z" fill={color} />}
    </svg>
  );
}

function Key({ k }: { k: string }) {
  return <span className="kbd">{k}</span>;
}

export default function Game() {
  const [base, setBase] = useState<Base>(BASE_PRESETS[0]);
  const airbase = useMemo(() => basesFor(base)[0], [base]);
  const [game, setGame] = useState<GameState>(() => newGame(1, BASE_PRESETS[0], basesFor(BASE_PRESETS[0])[0]));
  const [phase, setPhase] = useState<'menu' | 'playing' | 'over'>('menu');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [traffic, setTraffic] = useState<Asset[]>([]);
  const [dots, setDots] = useState<TrafficDot[]>([]);
  const [error, setError] = useState<{ text: string; at: number } | null>(null);
  const [best, setBest] = useState(0);
  const [newBest, setNewBest] = useState(false);
  const trafficRef = useRef<Asset[]>([]);
  useEffect(() => { trafficRef.current = traffic; }, [traffic]);

  useEffect(() => { setBest(Number(localStorage.getItem(BEST_KEY) ?? 0)); }, []);

  const start = useCallback((b: Base = base) => {
    setBase(b);
    setGame(newGame(Math.floor(Math.random() * 1e9), b, basesFor(b)[0]));
    setSelectedId(null);
    setError(null);
    setNewBest(false);
    setPhase('playing');
  }, [base]);

  // Live traffic around the base, every 10 s: real aircraft you should leave alone
  useEffect(() => {
    if (phase === 'menu') return;
    let alive = true;
    const load = () => fetchRealAircraft({ ...base, radiusKm: 50 }).then(ac => {
      if (alive) setTraffic(aircraftToAssets(ac).filter(a => !a.metadata?.onGround));
    });
    load();
    const id = setInterval(load, 10000);
    return () => { alive = false; clearInterval(id); };
  }, [phase, base]);

  // Game loop: fixed steps on wall time
  const running = phase === 'playing' && !game.paused && !game.over;
  useEffect(() => {
    if (!running) return;
    let last = performance.now();
    let acc = 0;
    const id = setInterval(() => {
      const now = performance.now();
      acc += Math.min(0.5, (now - last) / 1000);
      last = now;
      const ticks = Math.floor(acc / TICK);
      acc -= ticks * TICK;
      const wall = Date.now();
      const fixes: Record<string, TargetFix> = {};
      const nextDots: TrafficDot[] = [];
      for (const a of trafficRef.current) {
        const f = fixAt(a, wall);
        fixes[a.id] = f;
        nextDots.push({ ...f, id: a.id, name: a.name, altFt: a.position.altitude ? a.position.altitude / 0.3048 : undefined });
      }
      setDots(nextDots);
      setGame(g => {
        let next = g;
        for (let i = 0; i < ticks; i++) next = step(next, TICK, fixes);
        return next;
      });
    }, 100);
    return () => clearInterval(id);
  }, [running]);

  // Game over: record the best score once
  useEffect(() => {
    if (phase !== 'playing' || !game.over) return;
    setPhase('over');
    if (game.score > best) {
      setBest(game.score);
      setNewBest(true);
      localStorage.setItem(BEST_KEY, String(game.score));
    }
  }, [game.over, game.score, phase, best]);

  const act = useCallback((fn: (g: GameState) => ActionResult) => {
    setGame(g => {
      const r = fn(g);
      if (r.error) setError({ text: r.error, at: g.t });
      return r.game;
    });
  }, []);

  const selectedThreat = game.threats.find(t => t.id === selectedId && isActive(t)) ?? null;
  const selectedTraffic = !selectedThreat ? dots.find(d => d.id === selectedId) ?? null : null;
  const selectedAsset = selectedTraffic ? traffic.find(a => a.id === selectedTraffic.id) : undefined;

  const inbound = useMemo(() => game.threats
    .filter(t => t.status === 'inbound' || t.status === 'shadowed')
    .map(t => ({ t, eta: timeToBase(game, t) }))
    .sort((a, b) => (a.eta ?? Infinity) - (b.eta ?? Infinity)), [game]);

  const doScramble = useCallback(() => {
    const target = selectedThreat ?? selectedTraffic;
    if (target) act(g => scramble(g, target.id, target));
  }, [selectedThreat, selectedTraffic, act]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
      const k = e.key.toLowerCase();
      if (k === 'enter' && phase !== 'playing') { e.preventDefault(); start(); return; }
      if (phase !== 'playing') return;
      if (k === ' ') { e.preventDefault(); setGame(g => ({ ...g, paused: !g.paused })); return; }
      if (k === 'escape') return setSelectedId(null);
      if (k === 'n' || k === 'tab') {
        e.preventDefault();
        const ids = inbound.map(x => x.t.id);
        if (ids.length) setSelectedId(ids[(ids.indexOf(selectedId ?? '') + 1) % ids.length]);
        return;
      }
      if (k === 's') doScramble();
      if (!selectedId) return;
      if (k === 'f') act(g => order(g, selectedId, 'force-down'));
      if (k === 'e') act(g => order(g, selectedId, 'escort'));
      if (k === 'j') act(g => jam(g, selectedId));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [phase, start, inbound, selectedId, doScramble, act]);

  const flights = Array.from({ length: game.airbase.flights }, (_, i) => `${game.airbase.flightPrefix} ${i + 1}`);
  const ready = new Set(readyFlights(game));
  const toasts = game.events.filter(e => game.t - e.t < 4).slice(-3);
  const showError = error && game.t - error.at < 2.5;

  return (
    <div className="relative w-full h-screen overflow-hidden bg-bg">
      <GameMap game={game} traffic={phase === 'menu' ? [] : dots} selectedId={selectedId} onSelect={setSelectedId} />

      {/* HUD */}
      <header className="absolute top-3 left-3 right-3 z-[500] panel h-14 px-4 flex items-center gap-5">
        <div className="min-w-0">
          <div className="font-medium leading-5">Hold the base</div>
          <div className="text-xs text-text-3 truncate">{base.name} · jets from {airbase.name}</div>
        </div>
        <span className="flex-1" />
        {phase !== 'menu' && (
          <>
            <div className="text-center">
              <div className="text-[11px] text-text-3">Wave</div>
              <div className="font-mono tabular-nums">{game.wave || '—'}</div>
            </div>
            <div className="text-center min-w-16">
              <div className="text-[11px] text-text-3">Score</div>
              <div className="font-mono tabular-nums">{game.score}</div>
            </div>
            <div className="w-40 hidden sm:block">
              <div className="flex text-[11px] text-text-3"><span>Base integrity</span><span className="flex-1" /><span className="font-mono">{game.integrity}</span></div>
              <div className="mt-1 h-1.5 rounded-full bg-surface-3 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-[width] duration-300 ${game.integrity > 60 ? 'bg-accent' : game.integrity > 30 ? 'bg-high' : 'bg-critical'}`}
                  style={{ width: `${game.integrity}%` }}
                />
              </div>
            </div>
            <div className="hidden md:block">
              <div className="text-[11px] text-text-3">Jets</div>
              <div className="flex gap-2 mt-0.5">
                {flights.map(c => {
                  const air = game.sorties.some(s => s.callsign === c);
                  const rearmLeft = (game.rearm[c] ?? 0) - game.t;
                  return (
                    <span key={c} title={c} className={`font-mono text-xs ${ready.has(c) ? 'text-accent' : 'text-text-3'}`}>
                      {c.split(' ')[1]}{air ? '↑' : rearmLeft > 0 ? ` ${Math.ceil(rearmLeft)}s` : ''}
                    </span>
                  );
                })}
              </div>
            </div>
            <div className="hidden md:block">
              <div className="text-[11px] text-text-3">Jammer</div>
              <div className="flex gap-1 mt-1.5 items-center">
                {Array.from({ length: GAME.jamCharges }, (_, i) => (
                  <span key={i} className={`h-1.5 w-4 rounded-full ${i < game.jam.charges ? 'bg-accent' : i === game.jam.charges ? 'bg-surface-3 overflow-hidden' : 'bg-surface-3'}`}>
                    {i === game.jam.charges && <span className="block h-full bg-accent/50" style={{ width: `${game.jam.progress * 100}%` }} />}
                  </span>
                ))}
              </div>
            </div>
            <button onClick={() => setGame(g => ({ ...g, paused: !g.paused }))} disabled={phase !== 'playing'} className="btn" aria-pressed={game.paused}>
              {game.paused ? 'Resume' : 'Pause'}
            </button>
          </>
        )}
        <Link href="/monitor" className="btn btn-ghost px-2">Monitor</Link>
      </header>

      {/* Event toasts */}
      {phase === 'playing' && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 z-[500] grid gap-1 justify-items-center pointer-events-none" role="status">
          {toasts.map((e, i) => (
            <div key={`${e.t}-${i}`} className={`panel h-8 px-3 flex items-center gap-3 text-xs ${e.tone === 'bad' ? 'text-critical' : e.tone === 'good' ? 'text-text-1' : 'text-text-2'}`}>
              {e.text}
              {e.points ? <span className={`font-mono ${e.points > 0 ? 'text-accent' : 'text-critical'}`}>{e.points > 0 ? `+${e.points}` : e.points}</span> : null}
            </div>
          ))}
        </div>
      )}

      {/* Inbound threats, soonest impact first */}
      {phase === 'playing' && inbound.length > 0 && (
        <aside className="absolute top-20 right-3 z-[500] panel w-64 py-2 hidden md:block" aria-label="Inbound threats">
          <div className="px-3 pb-1 text-xs text-text-3">Inbound</div>
          <ul>
            {inbound.slice(0, 8).map(({ t, eta }) => (
              <li key={t.id}>
                <button
                  onClick={() => setSelectedId(t.id)}
                  aria-pressed={t.id === selectedId}
                  className="w-full h-8 px-3 grid grid-cols-[12px_1fr_auto] items-center gap-2 text-left hover:bg-surface-2 aria-pressed:bg-surface-2 transition-colors"
                >
                  <ThreatIcon kind={t.kind} color={t.status === 'shadowed' ? 'var(--accent)' : 'var(--high)'} />
                  <span className="truncate font-mono text-xs">{t.name}</span>
                  <span className={`font-mono tabular-nums text-xs ${t.status === 'shadowed' ? 'text-accent' : eta === null ? 'text-text-3' : eta < 15 ? 'text-critical' : 'text-text-2'}`}>
                    {t.status === 'shadowed' ? 'intercepted' : eta === null ? 'passing' : fmt(eta)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
      )}

      {/* Target card */}
      {phase === 'playing' && (selectedThreat || selectedTraffic) && (
        <section className="absolute bottom-4 left-1/2 -translate-x-1/2 z-[500] panel w-[min(440px,calc(100%-1.5rem))] p-4" aria-label="Selected target">
          {selectedThreat ? (() => {
            const t = selectedThreat;
            const eta = timeToBase(game, t);
            const km = rangeM(game, t) / 1000;
            const sortie = game.sorties.find(s => s.targetId === t.id);
            const inJamRange = km * 1000 <= GAME.jammerRangeM;
            return (
              <>
                <div className="flex items-baseline gap-2">
                  <ThreatIcon kind={t.kind} color={t.status === 'shadowed' ? 'var(--accent)' : 'var(--high)'} />
                  <h2 className="font-medium font-mono">{t.name}</h2>
                  <span className="text-xs text-text-2">{cue(t)}</span>
                </div>
                <dl className="mt-3 grid grid-cols-4 gap-2 text-xs">
                  <div><dt className="text-text-3">Range</dt><dd className="font-mono tabular-nums mt-0.5">{km.toFixed(1)} km</dd></div>
                  <div><dt className="text-text-3">Altitude</dt><dd className="font-mono tabular-nums mt-0.5">{t.altFt.toLocaleString('en-US')} ft</dd></div>
                  <div><dt className="text-text-3">Speed</dt><dd className="font-mono tabular-nums mt-0.5">{t.speedKts} kn</dd></div>
                  <div>
                    <dt className="text-text-3">Base in</dt>
                    <dd className={`font-mono tabular-nums mt-0.5 ${eta !== null && eta < 15 ? 'text-critical' : ''}`}>{eta === null ? 'Passing' : fmt(eta)}</dd>
                  </div>
                </dl>
                <div className="mt-4 grid grid-cols-2 gap-2">
                  {t.kind === 'drone' ? (
                    <button onClick={() => act(g => jam(g, t.id))} disabled={!inJamRange || game.jam.charges < 1} className="btn btn-primary col-span-2 h-10">
                      {!inJamRange ? `Out of jammer range · ${(GAME.jammerRangeM / 1000).toFixed(0)} km` : game.jam.charges < 1 ? 'Jammer recharging' : <>Jam <span className="opacity-60">downs every drone within 1.5 km</span> <Key k="J" /></>}
                    </button>
                  ) : t.status === 'shadowed' ? (
                    <>
                      <button onClick={() => act(g => order(g, t.id, 'force-down'))} className="btn btn-primary h-10">Force down <Key k="F" /></button>
                      <button onClick={() => act(g => order(g, t.id, 'escort'))} className="btn h-10">Escort out <Key k="E" /></button>
                    </>
                  ) : t.status === 'forced-down' || t.status === 'escorted' ? (
                    <div className="col-span-2 h-10 flex items-center text-xs text-text-2">
                      {t.status === 'forced-down' ? `Forced down, landing at ${game.airbase.icao}` : 'Escorted out of the area'}
                    </div>
                  ) : sortie ? (
                    <div className="col-span-2 h-10 flex items-center text-xs text-accent">
                      {sortie.callsign} {sortie.status === 'launching' ? 'launching' : 'intercepting'}
                    </div>
                  ) : (
                    <button onClick={doScramble} disabled={ready.size === 0} className="btn btn-primary col-span-2 h-10">
                      {ready.size ? <>Scramble {[...ready][0]} <Key k="S" /></> : 'No jets ready'}
                    </button>
                  )}
                </div>
              </>
            );
          })() : selectedTraffic && (
            <>
              <div className="flex items-baseline gap-2">
                <h2 className="font-medium font-mono">{selectedTraffic.name}</h2>
                <span className="text-xs text-text-2">Live ADS-B · real aircraft</span>
              </div>
              <p className="mt-2 text-xs text-text-2 leading-5">
                {selectedAsset?.metadata?.cooperative
                  ? `Squawk ${selectedAsset.metadata.squawk}, talking to ATC.`
                  : `Squawk ${selectedAsset?.metadata?.squawk ?? 'none'}.`} Real traffic is not part of the attack. Scrambling on it costs {Math.abs(GAME.points.civilianScramble)} points.
              </p>
              <button onClick={doScramble} disabled={ready.size === 0 || game.sorties.some(s => s.targetId === selectedTraffic.id)} className="btn mt-3 w-full h-10">
                Scramble anyway <Key k="S" />
              </button>
            </>
          )}
          {showError && <div className="mt-2 text-xs text-high">{error.text}</div>}
        </section>
      )}

      {phase === 'playing' && !selectedThreat && !selectedTraffic && inbound.length > 0 && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-[500] panel h-10 px-4 flex items-center gap-2 text-xs text-text-2">
          Select a threat on the map, or press <Key k="N" /> for the most urgent
        </div>
      )}

      {game.paused && phase === 'playing' && (
        <div className="absolute inset-0 z-[600] flex items-center justify-center bg-black/40 pointer-events-none">
          <div className="panel h-12 px-5 flex items-center text-text-1">Paused · <Key k="Space" /> to resume</div>
        </div>
      )}

      {/* Start */}
      {phase === 'menu' && (
        <div className="absolute inset-0 z-[600] flex items-center justify-center bg-black/55 p-4">
          <div className="panel w-full max-w-[540px] p-6">
            <h1 className="text-2xl font-medium">Hold the base</h1>
            <p className="mt-2 text-text-2 leading-6">
              Rogue aircraft and drone swarms are converging on a real base, in waves. The real air traffic over that city is flying too, and it is not part of the attack.
            </p>
            <div className="mt-5 text-xs text-text-3 mb-2">Choose a base</div>
            <div className="grid grid-cols-2 gap-1">
              {BASE_PRESETS.map(b => (
                <button key={b.name} onClick={() => { setBase(b); setGame(newGame(1, b, basesFor(b)[0])); }} aria-pressed={b.name === base.name} className="btn justify-start h-10">
                  <span className="truncate">{b.name}</span>
                </button>
              ))}
            </div>
            <dl className="mt-5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-xs text-text-2 items-baseline">
              <dt className="text-high">◆ Aircraft</dt><dd>Scramble fighters from {airbase.name} <Key k="S" />, then force it down <Key k="F" /> or escort it out <Key k="E" /></dd>
              <dt className="text-high">■ Drones</dt><dd>Fighters can&apos;t catch them. Jam them once they are inside the dashed ring <Key k="J" />. One burst downs the whole group, charges recharge</dd>
              <dt className="text-text-3">Read the cues</dt><dd>A 7600 squawk is a lost airliner passing by. Real traffic is grey. Scrambling on either costs you</dd>
              <dt className="text-text-3">Lose</dt><dd>Every threat that reaches the red ring damages the base. At zero, it is overrun</dd>
            </dl>
            <div className="mt-6 flex items-center gap-3">
              <button onClick={() => start()} className="btn btn-primary h-11 px-6 text-sm">Start <Key k="Enter" /></button>
              {best > 0 && <span className="text-xs text-text-3">Best <span className="font-mono text-text-1">{best}</span></span>}
            </div>
          </div>
        </div>
      )}

      {/* Game over */}
      {phase === 'over' && (
        <div className="absolute inset-0 z-[600] flex items-center justify-center bg-black/55 p-4">
          <div className="panel w-full max-w-[440px] p-6" role="dialog" aria-labelledby="over-title">
            <h2 id="over-title" className="text-2xl font-medium text-critical">Base overrun</h2>
            <p className="mt-1 text-text-2">You held {game.wave - 1} wave{game.wave - 1 === 1 ? '' : 's'} at {base.name.split(' ·')[0]}.</p>
            <div className="mt-5 flex items-baseline gap-3">
              <span className="font-mono tabular-nums text-4xl">{game.score}</span>
              {newBest ? <span className="text-accent text-sm">New best</span> : <span className="text-xs text-text-3">Best {best}</span>}
            </div>
            <dl className="mt-5 grid grid-cols-3 gap-3 text-xs">
              <div><dt className="text-text-3">Threats stopped</dt><dd className="font-mono text-[15px] mt-1">{game.stats.stopped}</dd></div>
              <div><dt className="text-text-3">Hits taken</dt><dd className="font-mono text-[15px] mt-1 text-critical">{game.stats.hits}</dd></div>
              <div><dt className="text-text-3">Wasted sorties</dt><dd className={`font-mono text-[15px] mt-1 ${game.stats.wasted ? 'text-high' : ''}`}>{game.stats.wasted}</dd></div>
            </dl>
            <div className="mt-6 flex gap-2">
              <button onClick={() => start()} className="btn btn-primary h-10 px-5">Play again <Key k="Enter" /></button>
              <button onClick={() => setPhase('menu')} className="btn h-10">Change base</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
