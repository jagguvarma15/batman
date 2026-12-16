import { Link } from '@tanstack/react-router';
import { ArrowUpRight } from 'lucide-react';
import { AnimatePresence, m } from 'motion/react';
import { useState, type ReactNode } from 'react';
import { useOverview, type OverviewView } from './api.ts';
import { ago, compact, isToday, useNow } from './format.ts';
import { Command, Elapsed, Empty, INK, Inline, Mark, standing } from './parts.tsx';

export function Home() {
  const { data } = useOverview();
  const [older, setOlder] = useState(false);
  const now = useNow();
  if (!data) return null;
  const today = data.ended.filter((ticket) => isToday(ticket.endedAt));
  const before = data.ended.filter((ticket) => !isToday(ticket.endedAt));
  const nothing = !data.needs.length && !data.working.length && !data.idle.length && !data.ended.length;
  if (nothing) return <Empty title="No work yet">Ask for something on a thread stoXastic listens to, or from a terminal: <Command>{'stoxastic ask "fix the flaky login test"'}</Command></Empty>;

  return (
    <div className="space-y-10">
      <h1 className="sr-only">Home</h1>
      <Section title={data.needs.length ? `${data.needs.length} ${data.needs.length === 1 ? 'ticket needs' : 'tickets need'} you` : 'Nothing needs you'} lead>
        {data.needs.map((ticket) => <Item key={ticket.id} ticket={ticket} running={data.running} note={<Inline text={(ticket.stage === 'review' && ticket.said) || ticket.text} />} links={ticket.stage === 'review' ? ticket.text.split(' ') : []} />)}
      </Section>
      {data.working.length > 0 && (
        <Section title="In progress">
          {data.working.map((ticket) => <Item key={ticket.id} ticket={ticket} running={data.running} note={<Doing ticket={ticket} />} />)}
        </Section>
      )}
      {data.idle.length > 0 && (
        <Section title="Waiting on events">
          {data.idle.map((ticket) => <Item key={ticket.id} ticket={ticket} running={data.running} note={ticket.said && <Inline text={ticket.said} />} />)}
        </Section>
      )}
      {data.ended.length > 0 && (
        <Section title={today.length ? `${today.length} finished today` : 'Nothing finished today'}>
          {[...today, ...(older ? before : [])].map((ticket) => (
            <Item key={ticket.id} ticket={ticket} running={data.running} note={ticket.said && <Inline text={ticket.said} />} side={ticket.endedAt && ago(ticket.endedAt, now)} />
          ))}
          {before.length > 0 && !older && <li className="pt-3"><button type="button" className="button" onClick={() => setOlder(true)}>Show {before.length} from before today</button></li>}
        </Section>
      )}
    </div>
  );
}

function Section({ title, lead, children }: { title: string; lead?: boolean; children: ReactNode }) {
  return (
    <section>
      <h2 className={lead ? 'mb-2 text-title font-semibold tracking-tight' : 'mb-1 text-head font-semibold'}>{title}</h2>
      <ul className="divide-y divide-line"><AnimatePresence initial={false}>{children}</AnimatePresence></ul>
    </section>
  );
}

type Ticket = OverviewView['ended'][number];

function Item({ ticket, running, note, links = [], side }: { ticket: Ticket; running: boolean; note?: ReactNode; links?: string[]; side?: ReactNode }) {
  const at = standing(ticket, running);
  return (
    <m.li initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="relative -mx-3 px-3 py-3 hover:bg-raised/60">
      <div className="flex items-start gap-3">
        <span className="pt-0.5"><Mark of={at} size={18} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <Link to="/t/$id" params={{ id: ticket.id }} className="font-medium wrap-anywhere after:absolute after:inset-0">{ticket.title}</Link>
            <span className={`text-label font-medium ${INK[at.tone]}`}>{at.label}</span>
          </div>
          {note && <div className="mt-0.5 line-clamp-3 max-w-[75ch] whitespace-pre-line wrap-anywhere text-soft first-letter:uppercase">{note}</div>}
          {links.map((url) => (
            <a key={url} href={url} target="_blank" rel="noreferrer" className="relative z-1 mt-1 flex w-fit items-center gap-0.5 text-label font-medium underline decoration-line underline-offset-3 hover:decoration-current">
              Pull request {url.split('/').at(-1)} <ArrowUpRight size={14} aria-hidden />
            </a>
          ))}
        </div>
        <div className="shrink-0 text-right text-label text-faint">
          <p className="font-mono">{ticket.id}</p>
          <p className="tabular-nums">{side ?? `${compact(ticket.tokens)} tokens`}</p>
        </div>
      </div>
    </m.li>
  );
}

function Doing({ ticket: { now } }: { ticket: OverviewView['working'][number] }) {
  if (!now) return undefined;
  return (
    <>
      <p className="flex gap-2"><span className="min-w-0 truncate text-ink">{now.doing}</span> <span className="shrink-0 text-label leading-5 text-faint"><Elapsed since={now.since} />{now.spent !== undefined && ` · ${compact(now.spent)} tokens`}</span></p>
      {now.call && <p className="truncate font-mono text-label">{now.call.input || now.call.name}</p>}
    </>
  );
}
