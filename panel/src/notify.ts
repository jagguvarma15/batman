import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { OverviewView } from './api.ts';

const NAME = 'stoxastic-notify';
const listeners = new Set<() => void>();

export const canNotify = 'Notification' in window;
export const wantsNotice = () => canNotify && Notification.permission === 'granted' && localStorage.getItem(NAME) === 'on';

/** Turn notifications on, which asks the browser's leave, or off. Returns whether they are on. */
export async function setNotices(on: boolean): Promise<boolean> {
  if (on && Notification.permission === 'default') await Notification.requestPermission();
  localStorage.setItem(NAME, on ? 'on' : 'off');
  for (const tell of listeners) tell();
  return wantsNotice();
}

export const useNotices = () =>
  useSyncExternalStore((tell) => {
    listeners.add(tell);
    return () => listeners.delete(tell);
  }, wantsNotice);

/** Tell a person who is elsewhere when something begins to need them. What needed them already is not news. */
export function useNeedNotices(needs: OverviewView['needs'] | undefined, open: (id: string) => void): void {
  const known = useRef<Set<string>>(undefined);
  useEffect(() => {
    if (!needs) return;
    const before = known.current;
    known.current = new Set(needs.map((need) => `${need.id} ${need.stage}`));
    document.title = needs.length ? `(${needs.length}) stoXastic` : 'stoXastic';
    if (!before || !wantsNotice() || !document.hidden) return;
    for (const need of needs) {
      if (before.has(`${need.id} ${need.stage}`)) continue;
      const notice = new Notification(`${need.id}: ${need.label}`, { body: need.title, tag: need.id });
      notice.onclick = () => {
        window.focus();
        open(need.id);
      };
    }
  }, [needs, open]);
}
