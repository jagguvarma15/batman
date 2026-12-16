// The small pieces every screen is made of.

import { Ban, Check, CircleCheck, CircleDashed, CirclePause, CircleQuestionMark, CircleX, Copy, GitMerge, GitPullRequest, Hourglass, LoaderCircle, OctagonAlert, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { OverviewView } from './api.ts';
import { clock, useNow } from './format.ts';

type Row = Pick<OverviewView['ended'][number], 'stage' | 'end'>;
export type Tone = 'live' | 'ask' | 'bad' | 'good' | 'none';

export const INK: Record<Tone, string> = { live: 'text-live', ask: 'text-ask', bad: 'text-bad', good: 'text-good', none: 'text-faint' };

interface Standing {
  label: string;
  tone: Tone;
  Icon: LucideIcon;
  turning?: boolean;
}

const STAGE: Record<Exclude<Row['stage'], 'ended'>, Standing> = {
  paused: { label: 'Paused', tone: 'ask', Icon: CirclePause },
  'needs-answer': { label: 'Question', tone: 'ask', Icon: CircleQuestionMark },
  blocked: { label: 'Blocked', tone: 'bad', Icon: OctagonAlert },
  failed: { label: 'Failed', tone: 'bad', Icon: CircleX },
  review: { label: 'Ready for review', tone: 'ask', Icon: GitPullRequest },
  queued: { label: 'About to start', tone: 'none', Icon: CircleDashed },
  working: { label: 'Working', tone: 'live', Icon: LoaderCircle, turning: true },
  idle: { label: 'Waiting on an event', tone: 'none', Icon: Hourglass },
};
const ENDED: Record<NonNullable<Row['end']>, Standing> = {
  merged: { label: 'Merged', tone: 'good', Icon: GitMerge },
  completed: { label: 'Done', tone: 'good', Icon: CircleCheck },
  stopped: { label: 'Stopped', tone: 'none', Icon: Ban },
  closed: { label: 'Closed', tone: 'none', Icon: Ban },
  dropped: { label: 'Dropped', tone: 'none', Icon: Ban },
};

/** How a ticket stands, in a word, an icon and a tone. */
export function standing(ticket: Row, running: boolean): Standing {
  if (ticket.stage === 'ended') return ENDED[ticket.end ?? 'completed'];
  // Nothing works on it while no stoXastic runs, whatever the state says.
  if (ticket.stage === 'working' && !running) return { label: 'Interrupted', tone: 'ask', Icon: CirclePause };
  return STAGE[ticket.stage];
}

export function Mark({ of: { Icon, tone, turning }, size = 16 }: { of: Standing; size?: number }) {
  return <Icon size={size} aria-hidden className={`shrink-0 ${INK[tone]} ${turning ? 'animate-[spin_2s_linear_infinite]' : ''}`} />;
}

/** Time passing since a moment. */
export function Elapsed({ since }: { since: string }) {
  return <span className="font-mono tabular-nums">{clock(useNow(1000) - Date.parse(since))}</span>;
}

export function CopyButton({ text, label, className = 'button' }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState<boolean>();
  const copy = async () => {
    setCopied(await navigator.clipboard.writeText(text).then(() => true, () => false));
    setTimeout(() => setCopied(undefined), 1600);
  };
  return (
    <button type="button" className={className} onClick={copy}>
      {copied ? <Check size={14} aria-hidden className="text-good" /> : <Copy size={14} aria-hidden />}
      <span aria-live="polite">{copied === undefined ? label : copied ? 'Copied' : 'Could not copy'}</span>
    </button>
  );
}

const SPANS = /(`[^`\n]+`|https?:\/\/[^\s<>"'`)\]]+[^\s<>"'`)\].,;:!?])/;

/** One line of what somebody wrote, with its code and links told apart. */
export function Inline({ text }: { text: string }) {
  return text.split(SPANS).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith('`')) return <code key={index} className="rounded bg-raised px-1 py-px font-mono text-[0.9em]">{part.slice(1, -1)}</code>;
    return <a key={index} href={part} target="_blank" rel="noreferrer" className="underline decoration-line underline-offset-3 hover:decoration-current">{part}</a>;
  });
}

/** What somebody wrote, shown as they wrote it. It is only ever text: nothing in it becomes part of the page. */
export function Prose({ text, className = '' }: { text: string; className?: string }) {
  return (
    <div className={`space-y-2 wrap-anywhere ${className}`}>
      {text.trim().split(/^```.*\n([\s\S]*?)^```\s*$/m).map((part, index) => {
        if (index % 2) return <pre key={index} className="overflow-x-auto rounded-md bg-raised p-3 font-mono text-label">{part.trimEnd()}</pre>;
        return part.trim() && <p key={index} className="max-w-[70ch] whitespace-pre-wrap"><Inline text={part.trim()} /></p>;
      })}
    </div>
  );
}

/** Printed output, which keeps its lines. */
export const Output = ({ text }: { text: string }) => <pre tabIndex={0} className="max-h-72 overflow-auto rounded-md bg-raised p-3 font-mono text-label whitespace-pre-wrap wrap-anywhere text-soft">{text}</pre>;

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="max-w-[60ch] py-10">
      <p className="text-head font-medium">{title}</p>
      {children && <div className="mt-1 text-soft">{children}</div>}
    </div>
  );
}

export const Command = ({ children }: { children: string }) => <code className="rounded bg-raised px-1.5 py-0.5 font-mono text-label">{children}</code>;
