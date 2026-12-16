import { timeOf, useNow, ago } from './format.ts';
import { INK, Prose, type Tone } from './parts.tsx';
import { useShown } from './ticket.tsx';

const SAID: Record<string, string> = { request: 'asked', followup: 'replied', resume: 'asked again', recovery: 'noted', proof: 'sent the work back' };
const REPORT: Record<string, { label: string; tone: Tone }> = {
  progress: { label: 'reported progress', tone: 'none' },
  waiting: { label: 'is waiting', tone: 'none' },
  ready: { label: 'reported it ready', tone: 'good' },
  blocked: { label: 'is blocked', tone: 'bad' },
  failed: { label: 'failed', tone: 'bad' },
  dropped: { label: 'dropped it', tone: 'none' },
};

/** Everything said to the worker and by it, in the order it was said. */
export function Messages() {
  const { id, messages, reports } = useShown();
  const now = useNow();
  const all = [
    ...messages.map((message) => ({ at: message.at, who: message.from === 'stoxastic' ? 'stoXastic' : message.from, did: SAID[message.kind] ?? 'wrote', tone: 'none' as Tone, text: message.text, note: message.delivered ? '' : 'not read yet' })),
    ...reports.map((report) => {
      const { label, tone } = report.question ? { label: 'asked a question', tone: 'ask' as Tone } : REPORT[report.kind]!;
      return { at: report.at, who: id, did: label, tone, text: report.question ? `${report.summary}\n\n${report.question}` : report.summary, note: '' };
    }),
  ].sort((a, b) => a.at.localeCompare(b.at));
  return (
    <ol className="divide-y divide-line">
      {all.map((each, index) => (
        <li key={index} className="py-4 first:pt-0">
          <p className="mb-1 flex flex-wrap items-baseline gap-x-2">
            <span className="font-semibold">{each.who}</span>
            <span className={each.tone === 'none' ? 'text-soft' : INK[each.tone]}>{each.did}</span>
            {each.note && <span className="text-label text-ask">{each.note}</span>}
            <time dateTime={each.at} className="ml-auto text-label text-faint" title={timeOf(each.at)}>{ago(each.at, now)}</time>
          </p>
          <Prose text={each.text} />
        </li>
      ))}
    </ol>
  );
}
