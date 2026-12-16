import { CSPProvider } from '@base-ui/react/csp-provider';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { domAnimation, LazyMotion, MotionConfig } from 'motion/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { queries } from './api.ts';
import './app.css';
import { borrowKey, takeKey } from './key.ts';
import { router } from './router.tsx';

takeKey();
// The address of a panel that was started again differs only after the #, which loads no new page.
addEventListener('hashchange', () => takeKey() && queries.resetQueries());

await borrowKey();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <CSPProvider disableStyleElements>
      <QueryClientProvider client={queries}>
        <LazyMotion features={domAnimation} strict>
          <MotionConfig reducedMotion="user" transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}>
            <RouterProvider router={router} />
          </MotionConfig>
        </LazyMotion>
      </QueryClientProvider>
    </CSPProvider>
  </StrictMode>,
);
