import { createRootRoute, createRoute, createRouter, lazyRouteComponent } from '@tanstack/react-router';
import { Home } from './home.tsx';
import { Messages } from './messages.tsx';
import { Lost, Shell } from './shell.tsx';
import { StoryTab } from './story.tsx';
import { Ticket } from './ticket.tsx';

const root = createRootRoute({ component: Shell, notFoundComponent: Lost });
const home = createRoute({ getParentRoute: () => root, path: '/', component: Home });
// The charts and the change viewer are large, and are fetched when first opened.
const insights = createRoute({ getParentRoute: () => root, path: 'insights', component: lazyRouteComponent(() => import('./insights.tsx'), 'Insights') });
const ticket = createRoute({ getParentRoute: () => root, path: 't/$id', component: Ticket });
const story = createRoute({ getParentRoute: () => ticket, path: '/', component: StoryTab });
const changes = createRoute({ getParentRoute: () => ticket, path: 'changes', component: lazyRouteComponent(() => import('./changes.tsx'), 'Changes') });
const time = createRoute({ getParentRoute: () => ticket, path: 'time', component: lazyRouteComponent(() => import('./time.tsx'), 'Time') });
const messages = createRoute({ getParentRoute: () => ticket, path: 'messages', component: Messages });

export const router = createRouter({
  routeTree: root.addChildren([home, insights, ticket.addChildren([story, changes, time, messages])]),
  defaultPreload: 'intent',
  scrollRestoration: true,
  scrollToTopSelectors: ['#main'],
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
