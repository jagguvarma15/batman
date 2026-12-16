import { AlertDialog } from '@base-ui/react/alert-dialog';
import { useMutation } from '@tanstack/react-query';
import { Link, Outlet, useParams } from '@tanstack/react-router';
import { ArrowDown, ArrowLeft, ArrowUpRight, Check, Pause, Square, Undo2, X } from 'lucide-react';
import { createContext, use, type ReactNode } from 'react';
import { queries, Refused, stopTicket, useTicket, type TicketView } from './api.ts';
import { ago, compact, useNow } from './format.ts';
import { CopyButton, Elapsed, Empty, INK, Mark, Prose, standing, type Tone } from './parts.tsx';

const Shown = createContext<TicketView | undefined>(undefined);
/** The ticket on show, for its tabs. */
export const useShown = () => use(Shown)!;

export function Ticket() {
  const { id } = useParams({ from: '/t/$id' });
  // Another ticket starts afresh: what is open and what is closed belongs to one ticket.
  return <One key={id} id={id} />;
}

function One({ id }: { id: string }) {
  const { data: ticket, error } = useTicket(id);
  const now = useNow();
  if (!ticket) return error instanceof Refused && error.status === 404 ? <Empty title={`There is no ticket ${id}`}><Link to="/" className="underline">Go to Home</Link></Empty> : null;
  const at = standing(ticket, ticket.running);
  const { used, limit } = ticket.budget;

  return (
    <Shown value={ticket}>
      <article>
        <Link to="/" className="mb-3 inline-flex items-center gap-1 text-label text-soft md:hidden"><ArrowLeft size={14} aria-hidden /> All work</Link>
        <header>
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <div className="min-w-0 flex-1 basis-80">
              <p className={`flex items-center gap-1.5 text-label font-medium ${INK[at.tone]}`}><Mark of={at} size={14} /> {at.label}</p>
              <h1 className="mt-1 text-title font-semibold tracking-tight wrap-anywhere">{ticket.title}</h1>
              <p className="mt-1 text-label text-soft">
                <span className="font-mono">{ticket.id}</span> · asked by {ticket.from} {ago(ticket.createdAt, now)} on {ticket.thread} · {compact(used)}{limit !== null && ` of ${compact(limit)}`} tokens
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {ticket.prs.map((pr) => <a key={pr.url} href={pr.url} target="_blank" rel="noreferrer" className="button">Pull request {pr.number} <ArrowUpRight size={14} aria-hidden /></a>)}
              <CopyButton text={ticket.writeUp} label="Copy summary" />
              {ticket.stage !== 'ended' && <Stop ticket={ticket} />}
            </div>
          </div>
          <Way stations={ticket.route} ended={ticket.stage === 'ended'} />
          {ticket.need && <Need ticket={ticket} />}
          {ticket.now && <Now now={ticket.now} />}
        </header>
        <nav aria-label="Ticket" className="mt-6 mb-5 flex gap-5 border-b border-line">
          <Tab to="/t/$id" id={id}>Story</Tab>
          <Tab to="/t/$id/changes" id={id}>Changes</Tab>
          <Tab to="/t/$id/time" id={id}>Time</Tab>
          <Tab to="/t/$id/messages" id={id}>Messages</Tab>
        </nav>
        <Outlet />
      </article>
    </Shown>
  );
}

function Tab({ to, id, children }: { to: '/t/$id' | '/t/$id/changes' | '/t/$id/time' | '/t/$id/messages'; id: string; children: string }) {
  return (
    <Link to={to} params={{ id }} activeOptions={{ exact: true }} className="-mb-px border-b-2 border-transparent py-2 font-medium text-soft transition-colors hover:text-ink aria-[current=page]:border-ink aria-[current=page]:text-ink">
      {children}
    </Link>
  );
}

const STATION: Record<TicketView['route'][number]['at'], { tone: Tone; mark: ReactNode; said: string }> = {
  done: { tone: 'good', mark: <Check size={12} strokeWidth={3} />, said: 'done' },
  now: { tone: 'live', mark: <span className="size-2 rounded-full bg-current" />, said: 'now' },
  stuck: { tone: 'ask', mark: <Pause size={10} strokeWidth={3.5} />, said: 'stands still' },
  back: { tone: 'ask', mark: <Undo2 size={12} strokeWidth={2.5} />, said: 'sent back' },
  ahead: { tone: 'none', mark: null, said: 'not yet' },
};

/** The way from the request to its result, and how far the work has come. */
function Way({ stations, ended }: { stations: TicketView['route']; ended: boolean }) {
  return (
    <ol aria-label="Where it stands" className="mt-5 flex flex-wrap items-center gap-y-2">
      {stations.map((station, index) => {
        const { mark, said, ...shown } = STATION[station.at];
        // A review is under way, but it is a person it waits for.
        const tone = station.label === 'Review' && station.at === 'now' ? 'ask' : shown.tone;
        const ahead = station.at === 'ahead';
        return (
          <li key={station.label} className="flex items-center">
            {index > 0 && <span aria-hidden className={`mx-2.5 h-px w-5 sm:w-8 ${ahead ? 'bg-line' : 'bg-faint'}`} />}
            <span aria-hidden className={`mr-1.5 grid size-4.5 place-items-center rounded-full border ${INK[tone]} ${ahead ? 'border-line' : 'border-current'}`}>{station.at === 'stuck' && ended ? <X size={12} strokeWidth={3} /> : mark}</span>
            <span className={ahead ? 'text-faint' : station.at === 'now' ? 'font-semibold' : 'font-medium'}>{station.label}</span>
            {station.note ? <span className={`ml-1.5 text-label ${INK[tone]}`}>{station.note}</span> : <span className="sr-only">, {said}</span>}
          </li>
        );
      })}
    </ol>
  );
}

function Need({ ticket }: { ticket: TicketView }) {
  const { label, text } = ticket.need!;
  const review = ticket.stage === 'review';
  const tone = standing(ticket, ticket.running).tone;
  return (
    <section aria-label="What it needs from you" className={`mt-5 rounded-lg border p-4 ${tone === 'bad' ? 'border-bad/40 bg-bad/5' : 'border-ask/40 bg-ask/5'}`}>
      <h2 className={`mb-1 font-semibold ${INK[tone]}`}>{review ? 'The work is ready for you to review' : label}</h2>
      <Prose text={review ? (ticket.said ?? '') : text} />
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {ticket.reply.url !== undefined
          ? <a href={ticket.reply.url} target="_blank" rel="noreferrer" className="button">Reply on GitHub <ArrowUpRight size={14} aria-hidden /></a>
          : <>
              <span className="text-label text-soft">Reply from a terminal:</span>
              <code className="min-w-0 rounded bg-raised px-2 py-1 font-mono text-label wrap-anywhere">{ticket.reply.command}</code>
              <CopyButton text={ticket.reply.command} label="Copy command" />
            </>}
      </div>
    </section>
  );
}

function Now({ now }: { now: NonNullable<TicketView['now']> }) {
  return (
    <section aria-label="What it is doing now" className="mt-5 flex items-center gap-4 rounded-lg border border-live/35 bg-live/5 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{now.doing}</p>
        <p className="truncate font-mono text-label text-soft">{now.call ? now.call.input || now.call.name : now.checking ? 'running the checks' : 'thinking'}</p>
      </div>
      <p className="shrink-0 text-right text-label text-soft"><Elapsed since={now.call?.at ?? now.since} />{now.spent !== undefined && <><br />{compact(now.spent)} tokens</>}</p>
      <Link to="." hash="now" aria-label="Go to the step it is on" onClick={(event) => {
        event.preventDefault();
        document.getElementById('now')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }} className="grid size-8 shrink-0 place-items-center rounded-md text-soft hover:bg-raised"><ArrowDown size={16} aria-hidden /></Link>
    </section>
  );
}

function Stop({ ticket: { id, running } }: { ticket: TicketView }) {
  const stop = useMutation({ mutationFn: () => stopTicket(id), networkMode: 'always', onSuccess: () => queries.invalidateQueries({ queryKey: ['ticket', id] }) });
  if (stop.isSuccess) return <span className="button border-transparent bg-transparent text-soft hover:bg-transparent">{running ? 'Stopping' : 'Stops when stoXastic next starts'}</span>;
  return (
    <AlertDialog.Root>
      <AlertDialog.Trigger className="button"><Square size={12} aria-hidden /> Stop</AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 bg-black/40 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <AlertDialog.Popup className="fixed top-1/3 left-1/2 w-[min(26rem,calc(100vw-2rem))] -translate-1/2 rounded-xl border border-line bg-surface p-5 shadow-xl transition-[opacity,scale] duration-150 data-ending-style:scale-98 data-ending-style:opacity-0 data-starting-style:scale-98 data-starting-style:opacity-0">
          <AlertDialog.Title className="text-head font-semibold">Stop {id}?</AlertDialog.Title>
          <AlertDialog.Description className="mt-1.5 text-soft">The ticket ends, and whoever asked is told. A new message to stoXastic on its thread starts it again.</AlertDialog.Description>
          {stop.error && <p role="alert" className="mt-3 text-bad">{id} could not be stopped: {stop.error.message}</p>}
          <div className="mt-5 flex justify-end gap-2">
            <AlertDialog.Close className="button">Keep working</AlertDialog.Close>
            <button type="button" disabled={stop.isPending} onClick={() => stop.mutate()} className="button border-bad/50 text-bad">Stop {id}</button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
