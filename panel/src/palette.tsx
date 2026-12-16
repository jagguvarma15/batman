import { Autocomplete } from '@base-ui/react/autocomplete';
import { Dialog } from '@base-ui/react/dialog';
import { useNavigate } from '@tanstack/react-router';
import { ChartNoAxesColumn, House, Search } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import type { OverviewView } from './api.ts';
import { Mark, standing } from './parts.tsx';
import { inOrder } from './shell.tsx';

interface Item {
  value: string;
  label: string;
  mark: ReactNode;
  side: string;
  go(): void;
}

/** Go anywhere by typing a few letters of it. */
export default function Palette({ all, onClose }: { all: OverviewView; onClose(): void }) {
  const navigate = useNavigate();
  const groups = useMemo(() => [
    {
      value: 'Tickets',
      items: inOrder(all).map((row): Item => {
        const at = standing(row, all.running);
        return { value: row.id, label: `${row.id} ${row.title}`, mark: <Mark of={at} />, side: at.label, go: () => void navigate({ to: '/t/$id', params: { id: row.id } }) };
      }),
    },
    {
      value: 'Go to',
      items: [
        { value: 'home', label: 'Home', mark: <House size={16} aria-hidden />, side: '', go: () => void navigate({ to: '/' }) },
        { value: 'insights', label: 'Insights', mark: <ChartNoAxesColumn size={16} aria-hidden />, side: '', go: () => void navigate({ to: '/insights' }) },
      ] satisfies Item[] as Item[],
    },
  ].filter((group) => group.items.length), [all, navigate]);

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/40 transition-opacity duration-100 data-starting-style:opacity-0" />
        <Dialog.Popup aria-label="Go to" className="fixed top-[12vh] left-1/2 flex max-h-[min(30rem,76vh)] w-[min(36rem,calc(100vw-1.5rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-2xl transition-[opacity,scale] duration-100 data-starting-style:scale-98 data-starting-style:opacity-0">
          <Autocomplete.Root open inline items={groups} autoHighlight="always" keepHighlight>
            <div className="flex items-center gap-3 border-b border-line px-4">
              <Search size={16} aria-hidden className="text-faint" />
              <Autocomplete.Input aria-label="Search tickets" placeholder="Find a ticket" className="h-12 w-full bg-transparent text-base outline-none placeholder:text-faint" />
            </div>
            <Autocomplete.Empty><p className="px-4 py-6 text-soft empty:hidden">No ticket has those words.</p></Autocomplete.Empty>
            <Autocomplete.List className="min-h-0 overflow-y-auto overscroll-contain p-2 empty:hidden">
              {(group: { value: string; items: Item[] }) => (
                <Autocomplete.Group key={group.value} items={group.items} className="not-last:mb-2">
                  <Autocomplete.GroupLabel className="px-2 py-1 text-label font-medium text-faint">{group.value}</Autocomplete.GroupLabel>
                  <Autocomplete.Collection>
                    {(item: Item) => (
                      <Autocomplete.Item key={item.value} value={item} onClick={() => { item.go(); onClose(); }} className="flex h-9 items-center gap-2.5 rounded-md px-2 outline-none data-highlighted:bg-raised">
                        {item.mark}<span className="min-w-0 flex-1 truncate">{item.label}</span><span className="shrink-0 text-label text-faint">{item.side}</span>
                      </Autocomplete.Item>
                    )}
                  </Autocomplete.Collection>
                </Autocomplete.Group>
              )}
            </Autocomplete.List>
          </Autocomplete.Root>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
