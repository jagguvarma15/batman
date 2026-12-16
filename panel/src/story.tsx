import { Check, ChevronRight, CircleAlert, LoaderCircle, ShieldAlert, ShieldCheck, ShieldEllipsis, X } from 'lucide-react';
import { AnimatePresence, m } from 'motion/react';
import { memo, useState, type ReactNode } from 'react';
import type { Call, Step, Turn } from './api.ts';
import { compact, span, timeOf } from './format.ts';
import { Elapsed, Empty, INK, Inline, Output, Prose, type Tone } from './parts.tsx';
import { useShown } from './ticket.tsx';

const OUTCOME: Record<string, { label: string; tone: Tone }> = {
  ready: { label: 'Reported ready', tone: 'good' },
  unproven: { label: 'Said ready, sent back', tone: 'ask' },
  waiting: { label: 'Waiting', tone: 'none' },
  blocked: { label: 'Blocked', tone: 'bad' },
  failed: { label: 'Failed', tone: 'bad' },
  stopped: { label: 'Stopped', tone: 'ask' },
  dropped: { label: 'Dropped', tone: 'none' },
  interrupted: { label: 'Interrupted', tone: 'ask' },
};

export function StoryTab() {
  const { story, running, stage } = useShown();
  if (!story.length) return <Empty title="Nothing has run yet">{running && stage === 'queued' ? 'Work starts in a moment.' : 'The story begins when stoXastic starts on this ticket.'}</Empty>;
  return <div className="space-y-3">{story.map((turn, index) => <TurnPart key={turn.number} turn={turn} last={index === story.length - 1} />)}</div>;
}

const TurnPart = memo(function TurnPart({ turn, last }: { turn: Turn; last: boolean }) {
  // The newest turn is open when the page opens. After that only a person opens or closes one, so nothing moves while they read.
  const [open, setOpen] = useState(last);
  // Steps arrive in a turn that was live when it came on the page. They stay the same elements when it ends, so one that is open stays open.
  const [grows] = useState(turn.live);
  const ended = turn.outcome ? (OUTCOME[turn.outcome] ?? { label: turn.outcome, tone: 'none' as const }) : turn.live ? { label: 'Working', tone: 'live' as const } : { label: 'Cut off', tone: 'ask' as const };
  const facts = [turn.ms !== undefined && span(turn.ms), turn.usage && `${compact(turn.usage.input + turn.usage.output)} tokens`, turn.model].filter(Boolean).join(' · ');
  return (
    <section className="rounded-lg border border-line bg-surface">
      <h2>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-lg px-4 py-3 text-left hover:bg-raised/60">
          <Arrow open={open} />
          <span className="font-semibold">Turn {turn.number}</span>
          <span className="text-soft">{turn.title}</span>
          <span className={`text-label font-medium ${INK[ended.tone]}`}>{ended.label}</span>
          <span className="ml-auto text-label text-faint tabular-nums">{timeOf(turn.at)}{facts && ` · ${facts}`}</span>
        </button>
      </h2>
      <Folding open={open}>
        <ol className="px-4 pb-4">
          {grows
            ? <AnimatePresence initial={false}>{turn.steps.map((step, index) => <StepPart key={step.id} step={step} live={turn.live && index === turn.steps.length - 1} arriving />)}</AnimatePresence>
            : turn.steps.map((step) => <StepPart key={step.id} step={step} live={false} />)}
          {turn.stopped && <Row mark={<CircleAlert size={14} className="text-ask" />}><p className="text-ask">A limit stopped the turn: {turn.stopped}</p></Row>}
          {turn.error && <Row mark={<X size={14} className="text-bad" />}><p className="text-bad wrap-anywhere">{turn.error}</p></Row>}
          {turn.reports.filter((report) => report.kind !== 'progress' || turn.outcome === 'unproven').map((report, index) => (
            <Row key={index} mark={<span className={`size-2 rounded-full bg-current ${INK[ended.tone]}`} />} last>
              <p className={`text-label font-medium ${INK[ended.tone]}`}>{ended.label}</p>
              <Prose text={report.question ? `${report.summary}\n\n${report.question}` : report.summary} />
            </Row>
          ))}
        </ol>
      </Folding>
    </section>
  );
});

const Arrow = ({ open }: { open: boolean }) => <ChevronRight size={14} aria-hidden className={`shrink-0 text-faint transition-transform ${open ? 'rotate-90' : ''}`} />;

/** Content that folds open and shut. Shut, it is not on the page at all. */
function Folding({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <AnimatePresence initial={false}>
      {open && <m.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">{children}</m.div>}
    </AnimatePresence>
  );
}

/** One line of the story: a mark on the rail, and what happened beside it. */
function Row({ mark, children, last, id, arriving }: { mark: ReactNode; children: ReactNode; last?: boolean; id?: string; arriving?: boolean }) {
  const content = (
    <>
      {!last && <span aria-hidden className="absolute top-7 bottom-[-0.375rem] left-[9px] w-px bg-line" />}
      <span aria-hidden className="relative mt-0.5 grid size-[19px] shrink-0 place-items-center">{mark}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </>
  );
  const shape = { id, className: 'offscreen-cheap relative flex gap-3 py-1.5' };
  return arriving ? <m.li {...shape} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>{content}</m.li> : <li {...shape}>{content}</li>;
}

const StepPart = memo(function StepPart({ step, live, arriving }: { step: Step; live: boolean; arriving?: boolean }) {
  const proof = step.kind === 'proof';
  const [open, setOpen] = useState(proof && step.proof?.pass === false);
  const more = step.calls.length > 0 || step.said !== undefined || step.proof !== undefined;
  const running = live ? step.calls.findLast((call) => call.ms === undefined) : undefined;
  // A try that failed and then worked is how work goes. One that was left failing is worth a look.
  const failing = step.calls.findLast((call) => !call.by && call.work !== 'report')?.ok === false;
  const mark = live ? <LoaderCircle size={15} className="animate-[spin_2s_linear_infinite] text-live" />
    : proof ? (step.proof ? (step.proof.pass ? <ShieldCheck size={16} className="text-good" /> : <ShieldAlert size={16} className="text-ask" />) : <ShieldEllipsis size={16} className="text-faint" />)
    : failing ? <span className="size-2 rounded-full bg-bad" /> : <span className="size-1.5 rounded-full bg-faint" />;
  const head = (
    <>
      <span className="min-w-0 flex-1">
        <span className={`wrap-anywhere ${proof || live ? 'font-medium' : ''}`}><Inline text={step.title} /></span>
        {step.summary && !proof && <span className="block text-label text-faint">{step.summary}</span>}
        {failing && <span className="sr-only">, left failing</span>}
      </span>
      <span className="shrink-0 text-label leading-5.5 text-faint tabular-nums">{live ? <Elapsed since={step.at} /> : step.ms >= 1000 && span(step.ms)}</span>
    </>
  );
  return (
    <Row mark={mark} id={live ? 'now' : undefined} arriving={arriving}>
      {more
        ? <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="-mx-2 flex w-[calc(100%+1rem)] items-start gap-3 rounded-md px-2 text-left hover:bg-raised/70">{head}<span className="pt-1"><Arrow open={open} /></span></button>
        : <p className="flex items-start gap-3 pr-[26px]">{head}</p>}
      {running && !open && <p className="truncate font-mono text-label text-soft">{running.input || running.name}</p>}
      <Folding open={open}>
        <div className="space-y-3 pt-2 pb-2">
          {step.said && <Prose text={step.said} className="text-soft" />}
          {step.proof && <ProofPart proof={step.proof} />}
          {step.calls.length > 0 && <Calls calls={step.calls} live={live} />}
        </div>
      </Folding>
    </Row>
  );
});

const plain = (name: string) => name.replace(/^review:/, '').replace(/^mcp__stoxastic__/, '');

function Calls({ calls, live }: { calls: Call[]; live: boolean }) {
  return (
    <ul aria-label="Tool calls" className="rounded-md border border-line font-mono text-label">
      {calls.map((call) => (
        <li key={call.id} className={`offscreen-cheap flex items-start gap-3 px-3 py-1 ${call.by ? 'pl-8' : ''} ${call.ok === false ? 'bg-bad/7' : ''}`}>
          <span className="w-14 shrink-0 truncate text-faint" title={plain(call.name)}>{plain(call.name)}</span>
          <span className="min-w-0 flex-1 wrap-anywhere">{call.input}</span>
          {call.ok === false && <span className="text-bad">failed</span>}
          <span className="shrink-0 text-faint tabular-nums">{call.ms !== undefined ? span(call.ms) : live ? <Elapsed since={call.at} /> : 'cut off'}</span>
        </li>
      ))}
    </ul>
  );
}

const SEVERITY: Record<string, { label: string; tone: Tone }> = {
  'must-fix': { label: 'Must fix', tone: 'bad' },
  'should-fix': { label: 'Should fix', tone: 'ask' },
  note: { label: 'Note', tone: 'none' },
};

/** What stoXastic established itself: each check it ran, and what a second session found. */
function ProofPart({ proof }: { proof: NonNullable<Step['proof']> }) {
  const { checks = [], verdict, unreviewed, failed } = proof;
  // A leaked secret is in neither the checks nor the review, and older traces hold only this list.
  const others = failed.filter((what) => !(checks.length && what.startsWith('check: ')) && !(verdict && what.startsWith('review: ')));
  return (
    <div className="space-y-3">
      <ul className="space-y-2">
        {others.map((what) => <li key={what} className="flex gap-2 text-bad"><X size={15} aria-hidden className="mt-0.5 shrink-0" /> {what}</li>)}
        {checks.map((check) => (
          <li key={check.command}>
            <p className="flex items-start gap-2">
              {check.ok ? <Check size={15} aria-hidden className="mt-0.5 shrink-0 text-good" /> : <X size={15} aria-hidden className="mt-0.5 shrink-0 text-bad" />}
              <code className="min-w-0 font-mono text-label leading-5 wrap-anywhere">{check.command}</code>
              <span className={`shrink-0 text-label leading-5 ${check.ok ? 'text-soft' : 'text-bad'}`}>{check.ok ? 'passed' : 'failed'} in {span(check.ms)}</span>
            </p>
            {check.output && <div className="mt-1.5 ml-[23px]"><Output text={check.output} /></div>}
          </li>
        ))}
      </ul>
      {verdict && (
        <div>
          <p><span className="font-medium">A second session reviewed it.</span> <Inline text={verdict.summary} /></p>
          <ul className="mt-2 space-y-2">
            {verdict.findings.map((found, index) => <Found key={index} found={found} />)}
          </ul>
        </div>
      )}
      {unreviewed && <p className="text-soft">The change was not reviewed: {unreviewed}</p>}
    </div>
  );
}

export function Found({ found }: { found: NonNullable<NonNullable<Step['proof']>['verdict']>['findings'][number] }) {
  const { label, tone } = SEVERITY[found.severity]!;
  return (
    <li className="max-w-[75ch]">
      <span className={`font-medium ${INK[tone]}`}>{label}</span>
      {found.where && <code className="ml-2 font-mono text-label text-soft wrap-anywhere">{found.where}</code>}
      <span className="block text-soft"><Inline text={found.what} /></span>
    </li>
  );
}
