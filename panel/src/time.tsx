import { useMemo, useState, type ReactNode } from 'react';
import type { Call, Turn } from './api.ts';
import { clock, compact, span, timeOf, useNow } from './format.ts';
import { Empty } from './parts.tsx';
import { useShown } from './ticket.tsx';

type Lane = 'Thinking' | 'Looking' | 'Editing' | 'Running' | 'Helpers' | 'Checking' | 'Other';
const LANES: Lane[] = ['Thinking', 'Looking', 'Editing', 'Running', 'Helpers', 'Checking', 'Other'];
const LANE: Record<Call['work'], Lane> = { read: 'Looking', search: 'Looking', web: 'Looking', plan: 'Looking', edit: 'Editing', test: 'Running', command: 'Running', helper: 'Helpers', report: 'Other', other: 'Other' };

interface Bar {
  lane: Lane;
  from: number;
  to: number;
  what: string;
  failed?: boolean;
}

export function Time() {
  const { story } = useShown();
  if (!story.length) return <Empty title="No time spent yet" />;
  return <div className="space-y-4">{story.toReversed().map((turn) => <TurnTime key={turn.number} turn={turn} />)}</div>;
}

/** A turn as bars on lanes. What is left between a turn's calls is the model reading and writing. */
function barsOf(turn: Turn, until: number): Bar[] {
  const start = Date.parse(turn.at);
  const bars: Bar[] = [];
  for (const step of turn.steps) {
    const from = Date.parse(step.at);
    if (step.kind === 'proof') bars.push({ lane: 'Checking', from, to: step.proof ? from + step.ms : until, what: step.title, failed: step.proof?.pass === false });
    else {
      for (const call of step.calls) {
        if (call.by) continue;
        const at = Date.parse(call.at);
        bars.push({ lane: LANE[call.work], from: at, to: call.ms === undefined ? until : at + call.ms, what: call.input || call.name, failed: call.ok === false });
      }
    }
  }
  bars.sort((a, b) => a.from - b.from);
  const between: Bar[] = [];
  let busy = start;
  for (const bar of [...bars, { from: until, to: until }]) {
    if (bar.from - busy > 250) between.push({ lane: 'Thinking', from: busy, to: bar.from, what: 'The model was reading and writing' });
    busy = Math.max(busy, bar.to);
  }
  return [...bars, ...between];
}

/** Moments to mark, a round number of seconds or minutes apart. */
function marksOf(length: number): number[] {
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].map((s) => s * 1000).find((ms) => length / ms <= 5) ?? length / 4;
  return Array.from({ length: Math.floor(length / step) + 1 }, (_, index) => index * step).filter((at) => at < length * 0.95);
}

function TurnTime({ turn }: { turn: Turn }) {
  const now = useNow(turn.live ? 1000 : 60_000);
  const start = Date.parse(turn.at);
  const last = Math.max(start, ...turn.steps.flatMap((step) => [Date.parse(step.at) + step.ms]));
  const until = turn.ms !== undefined ? start + turn.ms : turn.live ? now : last;
  const length = Math.max(1000, until - start);
  const bars = useMemo(() => barsOf(turn, until), [turn, until]);
  const [at, setAt] = useState<Bar>();
  const left = (moment: number) => `${(100 * (moment - start)) / length}%`;
  const lanes = LANES.map((lane) => ({ lane, bars: bars.filter((bar) => bar.lane === lane) })).filter(({ bars }) => bars.length);
  const longest = bars.filter((bar) => bar.lane !== 'Thinking').toSorted((a, b) => b.to - b.from - (a.to - a.from)).slice(0, 5).filter((bar) => bar.to - bar.from >= 1000);
  const marks = marksOf(length);

  return (
    <section className="rounded-lg border border-line bg-surface p-4">
      <h2 className="mb-3 flex flex-wrap gap-x-2.5"><span className="font-semibold">Turn {turn.number}</span> <span className="text-soft">{turn.title}</span> <span className="ml-auto text-label text-faint tabular-nums">{timeOf(turn.at)} · {span(until - start)}</span></h2>
      <div onPointerLeave={() => setAt(undefined)}>
        {lanes.map(({ lane, bars }) => {
          const spent = bars.reduce((sum, bar) => sum + bar.to - bar.from, 0);
          return (
            <Lined key={lane} name={lane} value={span(spent)}>
              <div className="relative h-5.5" role="img" aria-label={`${lane}: ${span(spent)} in ${bars.length} ${bars.length === 1 ? 'part' : 'parts'}`}>
                {marks.map((mark) => <span key={mark} className="absolute inset-y-0 w-px bg-line" style={{ left: left(start + mark) }} />)}
                {bars.map((bar, index) => (
                  <span key={index} onPointerEnter={() => setAt(bar)} className="absolute inset-y-0 min-w-0.5" style={{ left: left(bar.from), width: `${(100 * (bar.to - bar.from)) / length}%` }}>
                    <span className={`absolute inset-x-0 inset-y-1 rounded-[3px] ${bar.failed ? 'bg-bad' : lane === 'Thinking' ? 'bg-faint/45' : 'bg-soft'} ${at === bar ? 'outline-2 outline-offset-1 outline-ink' : ''}`} />
                  </span>
                ))}
              </div>
            </Lined>
          );
        })}
        <Lined name="" value="">
          <div className="relative h-5 text-label text-faint tabular-nums">{marks.map((mark) => <span key={mark} className={`absolute top-0.5 ${mark ? '-translate-x-1/2' : ''}`} style={{ left: left(start + mark) }}>{clock(mark)}</span>)}</div>
        </Lined>
      </div>
      <Tokens turn={turn} start={start} length={length} />
      <p aria-hidden className="mt-3 h-5 truncate font-mono text-label text-soft">{at ? `${span(at.to - at.from)}${at.failed ? ' · failed' : ''} · ${at.what}` : <span className="font-sans text-faint">Point at a bar to see what it was.{bars.some((bar) => bar.failed) && ' Red ones failed.'}</span>}</p>
      {longest.length > 0 && (
        <div className="mt-3 border-t border-line pt-3">
          <h3 className="text-label font-medium text-soft">What took longest</h3>
          <ol className="mt-1 space-y-0.5 font-mono text-label">
            {longest.map((bar, index) => <li key={index} className="flex gap-3"><span className="w-16 shrink-0 text-right text-faint tabular-nums">{span(bar.to - bar.from)}</span><span className="min-w-0 wrap-anywhere">{bar.what}{bar.failed && <span className="text-bad"> failed</span>}</span></li>)}
          </ol>
        </div>
      )}
    </section>
  );
}

const Lined = ({ name, value, children }: { name: string; value: string; children: ReactNode }) => (
  <div className="flex items-center gap-3">
    <p className="flex w-32 shrink-0 justify-between text-label"><span className="text-soft">{name}</span> <span className="text-faint tabular-nums">{value}</span></p>
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);

/** Tokens building up over the turn, on the same time as the bars above. */
function Tokens({ turn, start, length }: { turn: Turn; start: number; length: number }) {
  const used = turn.usage && turn.usage.input + turn.usage.output;
  const points = turn.steps.flatMap((step) => step.calls).filter((call) => call.spent !== undefined && call.ms !== undefined).map((call) => [Date.parse(call.at) + call.ms! - start, call.spent!] as const).sort((a, b) => a[0] - b[0]);
  if (!points.length) return null;
  const most = Math.max(used ?? 0, ...points.map(([, spent]) => spent));
  const line = [[0, 0] as const, ...points, [length, most] as const].map(([at, spent]) => `${((1000 * at) / length).toFixed(1)},${(38 - (36 * spent) / most).toFixed(1)}`);
  return (
    <div className="mt-2">
      <Lined name="Tokens" value={compact(most)}>
        <svg viewBox="0 0 1000 40" preserveAspectRatio="none" role="img" aria-label={`Tokens used over the turn, ${compact(most)} in all`} className="block h-10 w-full text-soft">
          <polygon points={`0,38 ${line.join(' ')} 1000,38`} fill="currentColor" opacity="0.1" />
          <polyline points={line.join(' ')} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
      </Lined>
    </div>
  );
}
