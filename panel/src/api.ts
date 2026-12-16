import { QueryClient, useQuery } from '@tanstack/react-query';
import type { ChangeView, OverviewView, StatsView, TicketView } from '../../src/panel/view.ts';
import { key } from './key.ts';
import { wantsNotice } from './notify.ts';

export type { ChangeView, OverviewView, StatsView, TicketView };
export type Story = TicketView['story'];
export type Turn = Story[number];
export type Step = Turn['steps'][number];
export type Call = Step['calls'][number];
export type Finding = ChangeView['findings'][number];

/** The panel answered, and the answer was no. */
export class Refused extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** What each address last answered, so an answer that has not changed need not be sent again. */
const answers = new Map<string, { tag: string; body: unknown }>();

async function ask<T>(path: string, method = 'GET'): Promise<T> {
  const last = method === 'GET' ? answers.get(path) : undefined;
  const response = await fetch(path, { method, headers: { authorization: `Bearer ${key()}`, ...(last && { 'if-none-match': last.tag }) } });
  if (response.status === 304 && last) return last.body as T;
  const body = await response.json();
  if (!response.ok) throw new Refused(response.status, body.error ?? `The panel answered ${response.status}.`);
  const tag = response.headers.get('etag');
  if (tag && method === 'GET') answers.set(path, { tag, body });
  return body as T;
}

export const queries = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchInterval: 1000, refetchOnWindowFocus: true, networkMode: 'always' } },
});

export const useOverview = () =>
  // Asking on in the background is only for a person who wants to be told there.
  useQuery({ queryKey: ['overview'], queryFn: () => ask<OverviewView>('/api/overview'), refetchIntervalInBackground: wantsNotice() });

export const useTicket = (id: string) => useQuery({ queryKey: ['ticket', id], queryFn: () => ask<TicketView>(`/api/tickets/${id}`) });

export const useChange = (id: string) => useQuery({ queryKey: ['change', id], queryFn: () => ask<ChangeView>(`/api/tickets/${id}/change`), refetchInterval: 3000 });

export const useStats = () => useQuery({ queryKey: ['stats'], queryFn: () => ask<StatsView>('/api/stats'), refetchInterval: 10_000 });

export const stopTicket = (id: string) => ask<{ running: boolean }>(`/api/tickets/${id}/stop`, 'POST');
