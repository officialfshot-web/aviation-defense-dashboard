'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  newGame, step, label, scramble, resolve, debrief, rangeKm, RULES,
  Game, Contact, Truth, GameEvent,
} from '@/lib/trainer';
import { downloadText } from '@/lib/cot';

const TICK = 0.1;
const R = RULES.radarRangeKm;

const LABEL_TEXT: Record<Truth, string> = { civilian: 'Civilian', friendly: 'Friendly', unknown: 'Unidentified' };
const LABEL_COLOR: Record<Truth | 'none', string> = {
  none: 'var(--text-1)',
  civilian: 'var(--text-3)',
  friendly: 'var(--accent)',
  unknown: 'var(--high)',
};

const fmtClock = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;
const isLive = (c: Contact) => c.status === 'active' || c.status === 'escorting' || c.status === 'diverting';

/** Marker shape by the operator's label, so it reads without color too. */
function Blip({ c, selected }: { c: Contact; selected: boolean }) {
  const color = LABEL_COLOR[c.label ?? 'none'];
  const x = c.x;
  const y = -c.y;
  const h = (c.heading * Math.PI) / 180;
  const vec = (c.speedKts / 400) * 4; // leader line: ~1 min of travel, compressed
  const shape = !c.label
    ? <circle cx={x} cy={y} r={1.1} fill="none" stroke={color} strokeWidth={0.45} />
    : c.label === 'civilian'
      ? <circle cx={x} cy={y} r={1.1} fill={color} />
      : c.label === 'friendly'
        ? <path d={`M${x} ${y - 1.4} L${x + 1.4} ${y} L${x} ${y + 1.4} L${x - 1.4} ${y} Z`} fill={color} />
        : <rect x={x - 1.1} y={y - 1.1} width={2.2} height={2.2} fill={color} />;
  return (
    <g opacity={c.status === 'active' ? 1 : 0.45}>
      <line x1={x} y1={y} x2={x + Math.sin(h) * vec} y2={y - Math.cos(h) * vec} stroke={color} strokeWidth={0.3} opacity={0.7} />
      {selected && <circle cx={x} cy={y} r={2.6} fill="none" stroke="var(--text-1)" strokeWidth={0.3} />}
      {shape}
      <text x={x + 2.2} y={y - 1.2} fontSize={2.2} fill={color} fontFamily="var(--font-plex-mono)">{c.callsign ?? c.id}</text>
      <text x={x + 2.2} y={y + 1.6} fontSize={1.9} fill="var(--text-3)" fontFamily="var(--font-plex-mono)">
        {c.altFt !== undefined ? String(Math.round(c.altFt / 100)).padStart(3, '0') : '---'} {Math.round(c.speedKts / 10)}
      </text>
    </g>
  );
}

function Scope({ game, selectedId, onSelect }: { game: Game; selectedId: string | null; onSelect: (id: string) => void }) {
  const live = game.contacts.filter(isLive);
  return (
    <svg viewBox={`${-R - 4} ${-R - 4} ${2 * R + 8} ${2 * R + 8}`} className="w-full h-full" role="img" aria-label="Radar scope">
      <defs>
        <radialGradient id="scope-bg">
          <stop offset="0%" stopColor="#11161a" />
          <stop offset="100%" stopColor="#0c0e11" />
        </radialGradient>
        <linearGradient id="sweep" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.22" />
        </linearGradient>
      </defs>
      <circle r={R} fill="url(#scope-bg)" stroke="var(--line-strong)" strokeWidth={0.3} />
      {[20, 40].map(r => <circle key={r} r={r} fill="none" stroke="var(--line)" strokeWidth={0.25} />)}
      {[20, 40, 60].map(r => (
        <text key={r} x={1} y={-r + 2.4} fontSize={1.8} fill="var(--text-3)" fontFamily="var(--font-plex-mono)">{r} km</text>
      ))}
      <line x1={-R} y1={0} x2={R} y2={0} stroke="var(--line)" strokeWidth={0.2} />
      <line x1={0} y1={-R} x2={0} y2={R} stroke="var(--line)" strokeWidth={0.2} />
      <circle r={RULES.restrictedKm} fill="rgba(232,145,58,0.04)" stroke="var(--high)" strokeWidth={0.3} strokeDasharray="1.2 1.2" opacity={0.8} />
      <circle r={RULES.perimeterKm} fill="rgba(229,72,77,0.08)" stroke="var(--critical)" strokeWidth={0.4} />
      <text x={0} y={-RULES.restrictedKm - 1} fontSize={1.8} textAnchor="middle" fill="var(--high)">Restricted</text>
      <text x={0} y={-RULES.perimeterKm - 1} fontSize={1.8} textAnchor="middle" fill="var(--critical)">Perimeter</text>

      {/* The sweep is the one live, looping element: it marks the radar as running */}
      {!game.over && (
        <g className="radar-sweep">
          <path d={`M0 0 L0 ${-R} A${R} ${R} 0 0 1 ${R * Math.sin(Math.PI / 7)} ${-R * Math.cos(Math.PI / 7)} Z`} fill="url(#sweep)" />
          <line x1={0} y1={0} x2={0} y2={-R} stroke="var(--accent)" strokeWidth={0.3} opacity={0.6} />
        </g>
      )}

      {game.interceptors.filter(i => i.status !== 'ready').map(i => {
        const t = game.contacts.find(c => c.id === i.targetId);
        const toward = t && i.status !== 'rtb' ? Math.atan2(t.x - i.x, t.y - i.y) : Math.atan2(-i.x, -i.y);
        const deg = (toward * 180) / Math.PI;
        return (
          <g key={i.id}>
            {t && i.status !== 'rtb' && <line x1={i.x} y1={-i.y} x2={t.x} y2={-t.y} stroke="var(--accent)" strokeWidth={0.25} strokeDasharray="0.8 0.8" opacity={0.7} />}
            <path d="M0 -1.8 L1.2 1.2 L0 0.5 L-1.2 1.2 Z" fill="var(--accent)" transform={`translate(${i.x} ${-i.y}) rotate(${deg})`} />
            <text x={i.x + 1.8} y={-i.y + 3} fontSize={1.8} fill="var(--accent)" fontFamily="var(--font-plex-mono)">{i.callsign}</text>
          </g>
        );
      })}

      {live.map(c => (
        <g key={c.id} onClick={() => onSelect(c.id)} className="cursor-pointer">
          <circle cx={c.x} cy={-c.y} r={3.2} fill="transparent" />
          <Blip c={c} selected={c.id === selectedId} />
        </g>
      ))}
      <circle r={0.9} fill="var(--text-1)" />
    </svg>
  );
}

function Stat({ label, value, tone }: { label: string; value: React.ReactNode; tone?: string }) {
  return (
    <div>
      <dt className="text-xs text-text-3">{label}</dt>
      <dd className={`mt-1 font-mono tabular-nums text-[15px] ${tone ?? 'text-text-1'}`}>{value}</dd>
    </div>
  );
}

const EVENT_TONE: Partial<Record<GameEvent['kind'], string>> = {
  breach: 'bg-critical', vid: 'bg-accent', scramble: 'bg-accent', escort: 'bg-accent', divert: 'bg-accent', label: 'bg-text-3',
};

export default function Trainer() {
  const [game, setGame] = useState<Game | null>(null);
  const [paused, setPaused] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const last = useRef<number | null>(null);

  const start = useCallback((seed: number) => {
    setGame(newGame(seed));
    setSelectedId(null);
    setPaused(false);
    last.current = null;
  }, []);

  // Fixed-step loop on wall time; stops while paused, before the start, and after the end
  const running = !!game && !game.over && !paused;
  useEffect(() => {
    if (!running) return;
    let acc = 0;
    const id = setInterval(() => {
      const now = performance.now();
      acc += Math.min(0.5, last.current === null ? TICK : (now - last.current) / 1000);
      last.current = now;
      const ticks = Math.floor(acc / TICK);
      acc -= ticks * TICK;
      setGame(g => {
        let next = g!;
        for (let i = 0; i < ticks; i++) next = step(next, TICK);
        return next;
      });
    }, 100);
    return () => { clearInterval(id); last.current = null; };
  }, [running]);

  const selected = game?.contacts.find(c => c.id === selectedId && isLive(c)) ?? null;
  const live = useMemo(() => (game?.contacts.filter(isLive) ?? []).sort((a, b) => rangeKm(a) - rangeKm(b)), [game]);
  const ready = game?.interceptors.filter(i => i.status === 'ready').length ?? 0;
  const db = useMemo(() => (game ? debrief(game) : null), [game]);
  const latestAlert = game ? [...game.events].reverse().find(e => e.kind === 'breach' || e.kind === 'vid') : undefined;

  const act = useCallback((fn: (g: Game) => Game) => setGame(g => (g ? fn(g) : g)), []);

  const nextUnlabeled = useCallback(() => {
    const target = live.find(c => !c.label && c.status === 'active');
    if (target) setSelectedId(target.id);
  }, [live]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!game || game.over) return;
      if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
      const k = e.key.toLowerCase();
      if (k === ' ') { e.preventDefault(); setPaused(p => !p); return; }
      if (k === 'n') return nextUnlabeled();
      if (k === 'escape') return setSelectedId(null);
      if (!selectedId) return;
      if (k === '1') act(g => label(g, selectedId, 'civilian'));
      if (k === '2') act(g => label(g, selectedId, 'friendly'));
      if (k === '3') act(g => label(g, selectedId, 'unknown'));
      if (k === 's') act(g => scramble(g, selectedId));
      if (k === 'e') act(g => resolve(g, selectedId, 'escort'));
      if (k === 'd') act(g => resolve(g, selectedId, 'divert'));
      if (k === 'r') act(g => resolve(g, selectedId, 'release'));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [game, selectedId, act, nextUnlabeled]);

  const exportDebrief = () => {
    if (!game || !db) return;
    downloadText(`id-trainer-debrief-seed-${game.seed}.json`, JSON.stringify({
      seed: game.seed, result: game.over, score: game.score, breaches: game.breaches,
      accuracy: db.accuracy, meanSecondsToLabel: db.meanSecondsToLabel, contacts: db.rows, events: game.events,
    }, null, 2), 'application/json');
  };

  return (
    <div className="h-screen overflow-y-auto bg-bg flex flex-col">
      <header className="h-12 shrink-0 flex items-center gap-4 px-4 border-b border-line bg-surface">
        <Link href="/" className="btn btn-ghost px-2">Dashboard</Link>
        <div className="h-4 w-px bg-line-strong" />
        <span className="font-medium">Airspace ID trainer</span>
        {game && <span className="font-mono text-xs text-text-3">Shift {game.seed}</span>}
        <span className="flex-1" />
        {game && !game.over && (
          <>
            <span className="hidden sm:inline text-xs text-text-3">Sim {RULES.timeScale}x</span>
            <button onClick={() => setPaused(p => !p)} aria-pressed={paused} className="btn w-24">{paused ? 'Resume' : 'Pause'}</button>
          </>
        )}
      </header>

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        <main className="relative flex-1 min-h-[360px] lg:min-h-0 flex items-center justify-center p-4">
          {game ? (
            <div className="w-full h-full max-w-[860px] max-h-[860px] aspect-square">
              <Scope game={game} selectedId={selectedId} onSelect={setSelectedId} />
            </div>
          ) : null}

          {paused && game && !game.over && (
            <div className="absolute top-4 left-1/2 -translate-x-1/2 panel h-10 px-4 flex items-center text-text-2">Paused · Space to resume</div>
          )}

          {!game && (
            <div className="panel max-w-[520px] p-6">
              <h1 className="text-xl font-medium">Hold the airspace for one shift</h1>
              <p className="mt-2 text-text-2 leading-6">
                Contacts enter radar coverage around the base. Classify each one from what a controller can see, and scramble an
                interceptor when the cues are not enough. Anything unidentified that reaches the perimeter is a breach.
              </p>
              <dl className="mt-5 grid grid-cols-[112px_1fr] gap-y-2 text-xs">
                <dt className="text-text-3">Civilian</dt><dd>Airline callsign, discrete squawk, filed flight plan. A 7600 squawk is a radio failure, not a threat</dd>
                <dt className="text-text-3">Friendly</dt><dd>Valid IFF reply and a military callsign on a filed plan</dd>
                <dt className="text-text-3">Unidentified</dt><dd>No transponder, a VFR 1200 code with no plan, or off its filed route, inbound to the base</dd>
                <dt className="text-text-3">Intercept</dt><dd>An interceptor gets eyes on the contact, then you escort it out or divert it to land. Two jets on alert, 60 s of fuel each</dd>
              </dl>
              <dl className="mt-5 grid grid-cols-3 gap-4 text-xs">
                <Stat label="Shift" value={fmtClock(RULES.shiftSeconds)} />
                <Stat label="Lose at" value={`${RULES.maxBreaches} breaches`} />
                <Stat label="Sim speed" value={`${RULES.timeScale}x`} />
              </dl>
              <div className="mt-6 flex gap-2">
                <button onClick={() => start(Math.floor(Math.random() * 900000) + 100000)} className="btn btn-primary h-10 px-5">Start shift</button>
              </div>
              <p className="mt-4 text-xs text-text-3">
                Keys: <span className="kbd">N</span> next unclassified · <span className="kbd">1</span> <span className="kbd">2</span> <span className="kbd">3</span> classify ·
                {' '}<span className="kbd">S</span> scramble · <span className="kbd">E</span> escort · <span className="kbd">D</span> divert · <span className="kbd">R</span> release · <span className="kbd">Space</span> pause
              </p>
            </div>
          )}

          {game?.over && db && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/60 p-4">
              <div role="dialog" aria-modal="true" aria-labelledby="debrief-title" className="panel w-full max-w-[640px] max-h-full overflow-y-auto scroll-thin p-6">
                <h2 id="debrief-title" className={`text-xl font-medium ${game.over === 'won' ? 'text-text-1' : 'text-critical'}`}>
                  {game.over === 'won' ? 'Shift complete' : 'Airspace lost'}
                </h2>
                <p className="mt-1 text-text-2">
                  {game.over === 'won'
                    ? `You held the base with ${game.breaches} breach${game.breaches === 1 ? '' : 'es'}.`
                    : `${RULES.maxBreaches} unidentified contacts reached the perimeter at ${fmtClock(game.t)}.`}
                </p>
                <dl className="mt-5 grid grid-cols-4 gap-4">
                  <Stat label="Score" value={game.score} />
                  <Stat label="Accuracy" value={db.accuracy === null ? '—' : `${Math.round(db.accuracy * 100)}%`} />
                  <Stat label="Time to classify" value={db.meanSecondsToLabel === null ? '—' : `${db.meanSecondsToLabel} s`} />
                  <Stat label="Unclassified" value={db.missed} tone={db.missed ? 'text-high' : undefined} />
                </dl>
                <table className="mt-5 w-full text-xs">
                  <thead className="text-text-3 text-left">
                    <tr><th className="font-normal py-1">Contact</th><th className="font-normal">Truth</th><th className="font-normal">Your call</th><th className="font-normal text-right">Time</th><th className="font-normal">Outcome</th></tr>
                  </thead>
                  <tbody>
                    {db.rows.map(r => (
                      <tr key={r.id} className="border-t border-line">
                        <td className="py-1.5 font-mono">{r.callsign}</td>
                        <td>{LABEL_TEXT[r.truth]}</td>
                        <td className={!r.label ? 'text-text-3' : r.label === r.truth ? 'text-text-1' : 'text-critical'}>
                          {r.label ? LABEL_TEXT[r.label] : 'None'}
                        </td>
                        <td className="text-right font-mono tabular-nums text-text-2">{r.secondsToLabel !== undefined ? `${r.secondsToLabel} s` : '—'}</td>
                        <td className={`pl-3 ${r.outcome === 'breached' ? 'text-critical' : 'text-text-2'}`}>{r.outcome}{r.intercepted ? ' · intercepted' : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="mt-6 flex flex-wrap gap-2">
                  <button onClick={() => start(game.seed)} className="btn btn-primary h-10 px-4">Replay this shift</button>
                  <button onClick={() => start(Math.floor(Math.random() * 900000) + 100000)} className="btn h-10 px-4">New shift</button>
                  <button onClick={exportDebrief} className="btn h-10 px-4">Export debrief</button>
                </div>
              </div>
            </div>
          )}
        </main>

        {game && (
          <aside className="lg:w-[360px] shrink-0 border-t lg:border-t-0 lg:border-l border-line bg-surface flex flex-col lg:overflow-y-auto scroll-thin">
            <dl className="grid grid-cols-3 gap-4 p-4 border-b border-line">
              <Stat label="Time left" value={fmtClock(RULES.shiftSeconds - game.t)} />
              <Stat label="Score" value={game.score} tone={game.score < 0 ? 'text-critical' : undefined} />
              <Stat label="Accuracy" value={db?.accuracy == null ? '—' : `${Math.round(db.accuracy * 100)}%`} />
              <Stat
                label="Breaches"
                value={<span aria-label={`${game.breaches} of ${RULES.maxBreaches}`} className="flex gap-1 h-[22px] items-center">
                  {Array.from({ length: RULES.maxBreaches }, (_, i) => (
                    <span key={i} className={`size-2.5 rounded-full ${i < game.breaches ? 'bg-critical' : 'bg-surface-3'}`} />
                  ))}
                </span>}
              />
              <Stat label="Jets ready" value={`${ready}/${game.interceptors.length}`} tone={ready ? undefined : 'text-high'} />
              <Stat label="On scope" value={live.length} />
            </dl>

            {latestAlert && game.t - latestAlert.t < 6 && (
              <div role="status" className={`mx-4 mt-4 rounded-lg px-3 py-2 text-xs border ${latestAlert.kind === 'breach' ? 'border-critical/40 text-critical bg-critical/10' : 'border-accent/30 text-text-1 bg-accent/10'}`}>
                {latestAlert.detail}
              </div>
            )}

            <section className="p-4 border-b border-line" aria-label="Selected contact">
              {selected ? (
                <>
                  <div className="flex items-baseline gap-2">
                    <h2 className="text-[15px] font-medium font-mono">{selected.callsign ?? selected.id}</h2>
                    {selected.label && <span className="text-xs" style={{ color: LABEL_COLOR[selected.label] }}>{LABEL_TEXT[selected.label]}</span>}
                    <span className="flex-1" />
                    <span className="font-mono tabular-nums text-xs text-text-3">{rangeKm(selected).toFixed(1)} km</span>
                  </div>
                  <dl className="mt-3 grid grid-cols-[96px_1fr] gap-y-1.5 text-xs">
                    <dt className="text-text-3">Squawk</dt><dd className="font-mono">{selected.squawk ?? 'No reply'}</dd>
                    <dt className="text-text-3">Altitude</dt><dd className="font-mono">{selected.altFt !== undefined ? `${selected.altFt.toLocaleString('en-US')} ft` : 'Unknown, primary return only'}</dd>
                    <dt className="text-text-3">Speed</dt><dd className="font-mono">{selected.speedKts} kn</dd>
                    <dt className="text-text-3">Heading</dt><dd className="font-mono">{String(Math.round(selected.heading)).padStart(3, '0')}°</dd>
                    <dt className="text-text-3">Flight plan</dt><dd className={selected.flightPlan === 'filed' ? '' : 'text-high'}>{selected.flightPlan === 'filed' ? 'Filed, on route' : selected.flightPlan === 'deviating' ? 'Filed, off route' : 'None on file'}</dd>
                    <dt className="text-text-3">IFF</dt><dd>{selected.iff === 'valid' ? 'Valid military reply' : 'No military reply'}</dd>
                    {selected.vid && <><dt className="text-text-3">Visual ID</dt><dd className="text-accent">{LABEL_TEXT[selected.truth]}</dd></>}
                  </dl>

                  <div className="mt-4 text-xs text-text-3 mb-2">Classify</div>
                  <div className="grid grid-cols-3 gap-1">
                    {(['civilian', 'friendly', 'unknown'] as Truth[]).map((t, i) => (
                      <button key={t} onClick={() => act(g => label(g, selected.id, t))} aria-pressed={selected.label === t} className="btn px-2">
                        {LABEL_TEXT[t]} <span className="text-text-3 font-mono">{i + 1}</span>
                      </button>
                    ))}
                  </div>

                  <div className="mt-4 text-xs text-text-3 mb-2">Intercept</div>
                  {selected.vid && selected.status === 'active' ? (
                    <div className="grid grid-cols-3 gap-1">
                      <button onClick={() => act(g => resolve(g, selected.id, 'escort'))} className="btn px-2">Escort out</button>
                      <button onClick={() => act(g => resolve(g, selected.id, 'divert'))} className="btn px-2">Divert</button>
                      <button onClick={() => act(g => resolve(g, selected.id, 'release'))} className="btn px-2">Release</button>
                    </div>
                  ) : (
                    <button
                      onClick={() => act(g => scramble(g, selected.id))}
                      disabled={!!selected.interceptorId || ready === 0 || selected.status !== 'active'}
                      className="btn w-full"
                    >
                      {selected.interceptorId
                        ? selected.vid ? 'Resolved' : `${game.interceptors.find(i => i.id === selected.interceptorId)?.callsign} inbound`
                        : ready === 0 ? 'No jets on alert' : 'Scramble interceptor'} {!selected.interceptorId && ready > 0 && <span className="text-text-3 font-mono">S</span>}
                    </button>
                  )}
                </>
              ) : (
                <div className="text-text-3 text-xs leading-5">
                  Select a contact on the scope or below. <span className="kbd">N</span> jumps to the nearest unclassified one.
                </div>
              )}
            </section>

            <section className="border-b border-line" aria-label="Contacts">
              <div className="h-10 flex items-center px-4 text-xs text-text-3">Contacts by range</div>
              <ul className="pb-2">
                {live.map(c => (
                  <li key={c.id}>
                    <button
                      onClick={() => setSelectedId(c.id)}
                      aria-pressed={c.id === selectedId}
                      className="w-full h-8 px-4 grid grid-cols-[1fr_auto_56px] items-center gap-2 text-left hover:bg-surface-2 aria-pressed:bg-surface-2 transition-colors"
                    >
                      <span className="font-mono truncate">{c.callsign ?? c.id}</span>
                      <span className="text-xs" style={{ color: LABEL_COLOR[c.label ?? 'none'] }}>
                        {c.status !== 'active' ? (c.status === 'escorting' ? 'Escorted' : 'Diverting') : c.label ? LABEL_TEXT[c.label] : 'Unclassified'}
                      </span>
                      <span className="font-mono tabular-nums text-right text-xs text-text-3">{rangeKm(c).toFixed(0)} km</span>
                    </button>
                  </li>
                ))}
                {live.length === 0 && <li className="px-4 pb-2 text-xs text-text-3">Scope clear</li>}
              </ul>
            </section>

            <section className="p-4" aria-label="Event log">
              <div className="text-xs text-text-3 mb-2">Log</div>
              <ol className="grid gap-1.5">
                {[...game.events].reverse().filter(e => e.kind !== 'spawn').slice(0, 10).map((e, i) => (
                  <li key={i} className="grid grid-cols-[8px_36px_1fr_auto] items-baseline gap-2 text-xs">
                    <span className={`size-2 rounded-full self-center ${EVENT_TONE[e.kind] ?? 'bg-text-3'}`} />
                    <span className="font-mono tabular-nums text-text-3">{fmtClock(e.t)}</span>
                    <span className="text-text-1">{e.detail}</span>
                    <span className={`font-mono tabular-nums ${e.points > 0 ? 'text-accent' : e.points < 0 ? 'text-critical' : 'text-text-3'}`}>
                      {e.points ? (e.points > 0 ? `+${e.points}` : e.points) : ''}
                    </span>
                  </li>
                ))}
              </ol>
            </section>
          </aside>
        )}
      </div>
    </div>
  );
}
