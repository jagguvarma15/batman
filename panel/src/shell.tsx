import { Switch } from '@base-ui/react/switch';
import { Link, Outlet, useNavigate, useParams } from '@tanstack/react-router';
import { ChartNoAxesColumn, House, Search } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Refused, useOverview, type OverviewView } from './api.ts';
import { compact } from './format.ts';
import { canNotify, setNotices, useNeedNotices, useNotices } from './notify.ts';
import { Command, Empty, Mark, standing } from './parts.tsx';

const Palette = lazy(() => import('./palette.tsx'));

type Row = OverviewView['needs'][number] | OverviewView['working'][number] | OverviewView['ended'][number];

/** The tickets in the order the list shows them, which is the order the keyboard walks. */
export const inOrder = (all: OverviewView): Row[] => [...all.needs, ...all.working, ...all.idle, ...all.ended];

const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

export function Shell() {
  const { data, error } = useOverview();
  const navigate = useNavigate();
  const { id } = useParams({ strict: false });
  const [searching, setSearching] = useState(false);
  const open = useCallback((ticket: string) => void navigate({ to: '/t/$id', params: { id: ticket } }), [navigate]);
  useNeedNotices(data?.needs, open);

  useEffect(() => {
    const pressed = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        // Another question is open, and is answered first.
        if (document.querySelector('[role=alertdialog]')) return;
        setSearching((was) => !was);
        return;
      }
      if (!data || searching || typing(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
      const step = { j: 1, k: -1 }[event.key];
      if (!step) return;
      const rows = inOrder(data);
      const at = rows.findIndex((row) => row.id === id);
      const next = rows[at < 0 ? 0 : at + step];
      if (next) open(next.id);
    };
    addEventListener('keydown', pressed);
    return () => removeEventListener('keydown', pressed);
  }, [data, id, open, searching]);

  return (
    <div className="flex h-full flex-col">
      <Notices data={data} error={error} />
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Tickets" className="hidden w-72 shrink-0 flex-col border-r border-line md:flex">
          <div className="space-y-px p-3">
            <p className="px-2 pt-1 pb-3 text-head font-semibold tracking-tight">stoXastic</p>
            <button type="button" onClick={() => setSearching(true)} className="flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-soft hover:bg-raised">
              <Search size={16} aria-hidden /> Search <kbd className="ml-auto font-mono text-label text-faint">⌘K</kbd>
            </button>
            <Place to="/" Icon={House}>Home</Place>
            <Place to="/insights" Icon={ChartNoAxesColumn}>Insights</Place>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">{data && <Tickets all={data} />}</div>
          {data && <Foot all={data} />}
        </nav>
        <main id="main" className="min-w-0 flex-1 overflow-y-auto">
          <div className="flex items-center gap-1 border-b border-line px-3 py-2 md:hidden">
            <Link to="/" className="mr-auto px-1 font-semibold">stoXastic</Link>
            <button type="button" aria-label="Search" onClick={() => setSearching(true)} className="grid size-10 place-items-center rounded-md text-soft"><Search size={18} aria-hidden /></button>
            <Link to="/insights" aria-label="Insights" className="grid size-10 place-items-center rounded-md text-soft"><ChartNoAxesColumn size={18} aria-hidden /></Link>
          </div>
          <div className="mx-auto max-w-5xl px-4 py-6 md:px-10 md:py-8"><Outlet /></div>
        </main>
      </div>
      <Suspense>{data && searching && <Palette all={data} onClose={() => setSearching(false)} />}</Suspense>
    </div>
  );
}

function Place({ to, Icon, children }: { to: '/' | '/insights'; Icon: typeof House; children: string }) {
  return (
    <Link to={to} activeOptions={{ exact: true }} className="flex h-8 items-center gap-2.5 rounded-md px-2 text-soft hover:bg-raised aria-[current=page]:bg-raised aria-[current=page]:font-medium aria-[current=page]:text-ink">
      <Icon size={16} aria-hidden /> {children}
    </Link>
  );
}

function Tickets({ all }: { all: OverviewView }) {
  const groups: Array<[string, Row[]]> = [['Needs you', all.needs], ['In progress', all.working], ['Waiting on events', all.idle], ['Ended', all.ended]];
  return groups.map(([name, rows]) => rows.length > 0 && (
    <section key={name} aria-label={name} className="mt-3">
      <h2 className="flex justify-between px-2 pb-1 text-label font-medium text-faint">{name} <span className="tabular-nums">{name === 'Ended' ? all.endedCount : rows.length}</span></h2>
      <ul>
        {rows.map((row) => (
          <li key={row.id}>
            <Link to="/t/$id" params={{ id: row.id }} className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-raised aria-[current=page]:bg-raised aria-[current=page]:font-medium">
              <Mark of={standing(row, all.running)} />
              <span className="min-w-0 flex-1 truncate">{row.title}</span>
              <span className="font-mono text-label text-faint">{row.id}</span>
              <span className="sr-only">{standing(row, all.running).label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  ));
}

/** What today has used, and whether to be told when something needs a person. */
function Foot({ all }: { all: OverviewView }) {
  const notices = useNotices();
  const { used, limit } = all.today;
  const part = limit ? Math.min(1, used / limit) : 0;
  return (
    <div className="space-y-3 border-t border-line px-5 py-4 text-label text-soft">
      <div>
        <p className="flex justify-between"><span>Tokens today</span><span className="tabular-nums">{compact(used)}{limit !== null && ` of ${compact(limit)}`}</span></p>
        {limit !== null && (
          <div role="meter" aria-label="Tokens used today" aria-valuenow={used} aria-valuemin={0} aria-valuemax={limit} className="mt-1.5 h-1 overflow-hidden rounded-full bg-line">
            <div className={`h-full rounded-full ${part >= 1 ? 'bg-bad' : part > 0.8 ? 'bg-ask' : 'bg-soft'}`} style={{ width: `${part * 100}%` }} />
          </div>
        )}
      </div>
      {canNotify && (
        <label className="flex items-center justify-between gap-3">
          Notify me when I am needed
          <Switch.Root checked={notices} onCheckedChange={(on) => void setNotices(on)} className="flex h-4.5 w-8 shrink-0 items-center rounded-full bg-faint p-0.5 transition-colors data-checked:bg-live">
            <Switch.Thumb className="size-3.5 rounded-full bg-surface transition-transform data-checked:translate-x-3.5" />
          </Switch.Root>
        </label>
      )}
    </div>
  );
}

/** Whatever keeps the page from being true or current, said once and above everything. */
function Notices({ data, error }: { data?: OverviewView; error: Error | null }) {
  const said = !error ? data && !data.running && <>stoXastic is not running, so nothing here will change. Start it with <Command>stoxastic run</Command></>
    : !(error instanceof Refused) ? <>The panel was closed. What you see is from before that. Start it again with <Command>stoxastic panel</Command></>
    : error.status === 401 ? <>This page has no valid key. Open the whole address that <Command>stoxastic panel</Command> printed last.</>
    : <>The work could not be read: {error.message}</>;
  return (
    <div role="status">
      {said && <p className={`border-b border-line px-4 py-2 text-label ${error ? 'bg-bad/10 text-bad' : 'bg-ask/10 text-ask'}`}>{said}</p>}
      {data && data.unsent > 0 && !data.running && <p className="border-b border-line bg-ask/10 px-4 py-2 text-label text-ask">{data.unsent} {data.unsent === 1 ? 'reply is' : 'replies are'} written but not sent yet.</p>}
    </div>
  );
}

export const Lost = () => <Empty title="There is nothing at this address"><Link to="/" className="underline">Go to Home</Link></Empty>;
