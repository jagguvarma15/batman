import { ChevronRight, Columns2, Rows2 } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { Decoration, Diff, getChangeKey, Hunk, isDelete, isInsert, parseDiff, type FileData } from 'react-diff-view';
import 'react-diff-view/style/index.css';
import { useChange, type Finding } from './api.ts';
import './changes.css';
import { Empty } from './parts.tsx';
import { Found } from './story.tsx';
import { useShown } from './ticket.tsx';

const SPLIT = 'stoxastic-split';
/** A file with more changed lines than this starts closed. */
const LONG = 400;

const pathOf = (file: FileData) => (file.type === 'delete' ? file.oldPath : file.newPath);
const WHAT: Partial<Record<FileData['type'], string>> = { add: 'new', delete: 'deleted', rename: 'renamed', copy: 'copied' };

/** The file and line a finding names, such as src/total.ts:14. */
function placeOf(found: Finding): { path: string; line?: number } {
  const [, path = '', line] = /^(.+?)(?::(\d+))?(?:[-:]\d+)*$/.exec(found.where?.trim() ?? '') ?? [];
  return { path, ...(line && { line: Number(line) }) };
}
const names = (path: string, file: FileData) => path !== '' && (pathOf(file) === path || path.endsWith(`/${pathOf(file)}`) || pathOf(file).endsWith(`/${path}`));

export function Changes() {
  const { id, changed, stage } = useShown();
  const { data } = useChange(id);
  const [split, setSplit] = useState(() => localStorage.getItem(SPLIT) === 'yes');
  const files = useMemo(() => {
    try {
      return data?.diff ? parseDiff(data.diff, { nearbySequences: 'zip' }) : [];
    } catch {
      return undefined;
    }
  }, [data?.diff]);
  if (!data || !files) return data && <pre className="overflow-x-auto font-mono text-label">{data.diff}</pre>;
  if (!files.length) return <Empty title="No change to show">{changed ? '' : stage === 'working' ? 'The change is kept each time a turn ends. This one is still running.' : 'This ticket has changed no file in a repository.'}</Empty>;

  const general = data.findings.filter((found) => !files.some((file) => names(placeOf(found).path, file)));
  const total = files.map(count).reduce((sum, each) => ({ plus: sum.plus + each.plus, minus: sum.minus + each.minus }), { plus: 0, minus: 0 });
  const choose = (wanted: boolean) => {
    setSplit(wanted);
    localStorage.setItem(SPLIT, wanted ? 'yes' : 'no');
  };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p><span className="font-medium">{files.length} {files.length === 1 ? 'file' : 'files'} changed</span> <Counts {...total} /></p>
        {stage === 'working' && <p className="text-label text-faint">As the last turn left it</p>}
        <div role="group" aria-label="Layout" className="ml-auto hidden overflow-hidden rounded-md border border-line md:flex">
          {([[false, 'Unified', Rows2], [true, 'Side by side', Columns2]] as const).map(([value, label, Icon]) => (
            <button key={label} type="button" aria-pressed={split === value} onClick={() => choose(value)} className="flex h-7.5 items-center gap-1.5 bg-surface px-2.5 text-label text-soft aria-pressed:bg-raised aria-pressed:font-medium aria-pressed:text-ink"><Icon size={14} aria-hidden /> {label}</button>
          ))}
        </div>
      </div>
      {general.length > 0 && <ul aria-label="What the reviewer found" className="space-y-2 rounded-lg border border-line bg-surface p-4">{general.map((found, index) => <Found key={index} found={found} />)}</ul>}
      {files.map((file) => <File key={pathOf(file)} file={file} split={split} findings={data.findings.filter((found) => names(placeOf(found).path, file))} />)}
    </div>
  );
}

function count(file: FileData) {
  const changes = file.hunks.flatMap((hunk) => hunk.changes);
  return { plus: changes.filter(isInsert).length, minus: changes.filter(isDelete).length };
}

const Counts = ({ plus, minus }: { plus: number; minus: number }) => (
  <span className="font-mono text-label tabular-nums"><span className="text-good">+{plus}</span> <span className="text-bad">−{minus}</span></span>
);

const File = memo(function File({ file, split, findings }: { file: FileData; split: boolean; findings: Finding[] }) {
  const counts = count(file);
  const [open, setOpen] = useState(counts.plus + counts.minus <= LONG);
  const changes = file.hunks.flatMap((hunk) => hunk.changes);
  // A finding sits under the line it names, where that line is part of the change. Otherwise it heads the file.
  const widgets: Record<string, Finding[]> = {};
  const loose: Finding[] = [];
  for (const found of findings) {
    const { line } = placeOf(found);
    const change = changes.find((each) => (isInsert(each) ? each.lineNumber : isDelete(each) ? undefined : each.newLineNumber) === line && line !== undefined);
    if (change) (widgets[getChangeKey(change)] ??= []).push(found);
    else loose.push(found);
  }
  const shown = Object.fromEntries(Object.entries(widgets).map(([at, list]) => [at, <ul key={at} className="space-y-2 border-y border-line bg-surface px-4 py-3 font-sans">{list.map((found, index) => <Found key={index} found={found} />)}</ul>]));
  return (
    <section className="rounded-lg border border-line bg-surface">
      <h2>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-raised/60">
          <ChevronRight size={14} aria-hidden className={`shrink-0 text-faint transition-transform ${open ? 'rotate-90' : ''}`} />
          <span className="min-w-0 font-mono text-label wrap-anywhere">{file.type === 'rename' && `${file.oldPath} → `}{pathOf(file)}</span>
          {WHAT[file.type] && <span className="text-label text-faint">{WHAT[file.type]}</span>}
          {findings.length > 0 && <span className="text-label text-ask">{findings.length} {findings.length === 1 ? 'finding' : 'findings'}</span>}
          <span className="ml-auto shrink-0"><Counts {...counts} /></span>
        </button>
      </h2>
      {open && (
        <div className="offscreen-cheap overflow-x-auto rounded-b-lg border-t border-line">
          {loose.length > 0 && <ul className="space-y-2 border-b border-line px-4 py-3">{loose.map((found, index) => <Found key={index} found={found} />)}</ul>}
          {file.isBinary || !file.hunks.length
            ? <p className="px-4 py-3 text-soft">{file.isBinary ? 'A binary file.' : 'No line changed.'}</p>
            : <Diff viewType={split ? 'split' : 'unified'} diffType={file.type} hunks={file.hunks} widgets={shown}>
                {(hunks) => hunks.flatMap((hunk) => [
                  <Decoration key={`at ${hunk.content}`}><p className="bg-raised px-3 py-0.5 font-mono text-label text-faint">{hunk.content}</p></Decoration>,
                  <Hunk key={hunk.content} hunk={hunk} />,
                ])}
              </Diff>}
        </div>
      )}
    </section>
  );
});
