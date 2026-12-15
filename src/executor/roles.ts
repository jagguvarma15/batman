import { resolveRoutes, type Definition, type Route, type Settings } from '../providers.ts';

/**
 * The kinds of session stoXastic runs. `work` does a ticket's work, `review`
 * judges it before a person is told, `survey` learns a repository.
 */
export type Role = 'work' | 'review' | 'survey';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** What the config may say about one role. Anything left out is as for every session. */
export interface RoleSettings {
  /** The providers for this role, in order of preference. */
  use?: string[];
  /** The model for the first of them. */
  model?: string;
  /** How hard the model should think. */
  effort?: Effort;
}

/** Where one role's sessions run. */
export interface Seat {
  routes: Route[];
  effort?: Effort;
}

type Models = { use: string[]; settings: Record<string, Settings>; roles?: Partial<Record<Role, RoleSettings>> };

/**
 * Where each role's sessions run. A role the config does not mention runs
 * where everything runs. Giving the reviewer a different model from the
 * author is what makes its reading independent.
 */
export function resolveSeats(models: Models, providers: Record<string, Definition>, env: Record<string, string | undefined> = process.env): Record<Role, Seat> {
  const seat = (role: Role): Seat => {
    const wanted = models.roles?.[role] ?? {};
    const use = wanted.use ?? models.use;
    const first = use[0]!;
    // The role's model replaces the first provider's, as STOXASTIC_MODEL does for a run.
    const settings = wanted.model ? { ...models.settings, [first]: { ...models.settings[first], model: wanted.model } } : models.settings;
    return { routes: resolveRoutes({ use, settings }, providers, env), effort: wanted.effort };
  };
  return { work: seat('work'), review: seat('review'), survey: seat('survey') };
}

/**
 * The built-in tools a session is offered: the ones it is allowed, and no
 * others. A tool that is offered and then denied costs tokens on every
 * request and invites a model to try it.
 */
export function offered(allowed: string[]): string[] {
  return [...new Set(allowed.map((name) => name.split('(')[0]!.trim()).filter((name) => name && !name.startsWith('mcp__')))];
}
