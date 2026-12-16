import type { ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useStats, type StatsView } from './api.ts';
import { compact, span } from './format.ts';
import { Empty } from './parts.tsx';

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const dayName = (day: string) => new Date(`${day}T12:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const share = (part: number, whole: number) => (whole ? `${Math.round((100 * part) / whole)}%` : 'None yet');

export function Insights() {
  const { data } = useStats();
  if (!data) return null;
  const { models, days } = data;
  if (!models.length) return <Empty title="Nothing to count yet">Once a turn has ended, this shows what the work uses and how often it holds up.</Empty>;
  const tickets = sum(models.map((model) => model.tickets));
  const proved = sum(models.map((model) => model.proved));
  return (
    <div className="space-y-10">
      <h1 className="text-title font-semibold tracking-tight">Insights</h1>
      <dl className="grid grid-cols-2 gap-x-8 gap-y-5 sm:grid-cols-4">
        <Figure name="Tickets worked" value={String(tickets)} />
        <Figure name="Brought to ready" value={share(sum(models.map((model) => model.ready)), tickets)} />
        <Figure name="Proved the first time" value={share(sum(models.map((model) => model.first)), proved)} note={proved ? `of ${proved} checked` : undefined} />
        <Figure name="Tokens in 30 days" value={compact(sum(days.map((day) => day.tokens)))} />
      </dl>
      <section>
        <h2 className="text-head font-semibold">Tokens by day</h2>
        <p className="text-label text-soft">Counted on the day a turn ended</p>
        <Days days={days} />
      </section>
      <section>
        <h2 className="mb-2 text-head font-semibold">Models compared</h2>
        <Models models={models} />
      </section>
    </div>
  );
}

const Figure = ({ name, value, note }: { name: string; value: string; note?: string }) => (
  <div><dt className="text-label text-soft">{name}</dt><dd className="mt-0.5 text-title font-semibold">{value}{note && <span className="ml-1.5 text-label font-normal text-faint">{note}</span>}</dd></div>
);

function Days({ days }: { days: StatsView['days'] }) {
  const tick = { fill: 'var(--color-faint)', fontSize: 12 };
  return (
    <>
      <div className="mt-3 h-56" aria-hidden>
        <ResponsiveContainer>
          <BarChart data={days} margin={{ top: 4, right: 0, bottom: 0, left: 0 }} accessibilityLayer={false}>
            <CartesianGrid vertical={false} stroke="var(--color-line)" />
            <XAxis dataKey="day" tickFormatter={dayName} tick={tick} tickLine={false} axisLine={{ stroke: 'var(--color-line)' }} minTickGap={40} />
            <YAxis tickFormatter={compact} tick={tick} tickLine={false} axisLine={false} width={44} />
            <Tooltip cursor={{ fill: 'var(--color-raised)' }} isAnimationActive={false} content={({ active, payload }) => {
              const day = payload?.[0]?.payload as StatsView['days'][number] | undefined;
              return active && day && <div className="rounded-md border border-line bg-surface px-3 py-2 text-label shadow-md"><p className="font-medium">{dayName(day.day)}</p><p className="text-soft">{compact(day.tokens)} tokens, {day.turns} {day.turns === 1 ? 'turn' : 'turns'}</p></div>;
            }} />
            <Bar dataKey="tokens" fill="var(--color-soft)" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <details className="mt-2 text-label">
        <summary className="w-fit text-soft">Show as a table</summary>
        <Table head={['Day', 'Tokens', 'Turns']} rows={days.filter((day) => day.turns).toReversed().map((day) => [dayName(day.day), compact(day.tokens), day.turns])} />
      </details>
    </>
  );
}

function Models({ models }: { models: StatsView['models'] }) {
  return (
    <Table
      head={['Model', 'Tickets', 'Ready', 'Proved first time', 'Tokens per ticket', 'Time per turn', 'Failed calls']}
      rows={models.toSorted((a, b) => b.tickets - a.tickets).map((model) => [
        <span className="font-medium">{model.model}</span>,
        model.tickets,
        <Share part={model.ready} whole={model.tickets} />,
        <Share part={model.first} whole={model.proved} />,
        compact(model.tokens),
        span(model.ms),
        model.calls ? `${Math.round((100 * model.failed) / model.calls)}%` : '–',
      ])}
    />
  );
}

/** A share, with how many that is, since 100% of one ticket says little. */
const Share = ({ part, whole }: { part: number; whole: number }) => whole === 0 ? '–' : (
  <span className="inline-flex flex-col items-end gap-1">
    <span>{Math.round((100 * part) / whole)}% <span className="text-faint">of {whole}</span></span>
    <span aria-hidden className="h-1 w-20 overflow-hidden rounded-full bg-line"><span className="block h-full rounded-full bg-soft" style={{ width: `${(100 * part) / whole}%` }} /></span>
  </span>
);

const Table = ({ head, rows }: { head: string[]; rows: ReactNode[][] }) => (
  <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={`${head[0]}s`}>
    <table className="w-full text-right tabular-nums">
      <thead><tr className="border-b border-line text-label text-soft">{head.map((name) => <th key={name} scope="col" className="py-2 pl-6 font-medium whitespace-nowrap first:pl-0 first:text-left">{name}</th>)}</tr></thead>
      <tbody>{rows.map((row, index) => <tr key={index} className="border-b border-line align-top last:border-0">{row.map((cell, column) => <td key={column} className="py-2.5 pl-6 whitespace-nowrap first:pl-0 first:text-left">{cell}</td>)}</tr>)}</tbody>
    </table>
  </div>
);
