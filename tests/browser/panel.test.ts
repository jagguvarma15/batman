// The panel in a real browser. Needs Chrome, and the app built: npm run build:panel

import { AxeBuilder } from '@axe-core/playwright';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { saveChange } from '../../src/change.ts';
import { applyReport } from '../../src/core/engine.ts';
import { openPanel, type Panel } from '../../src/panel/server.ts';
import { statePath } from '../../src/runtime.ts';
import { loadState, saveState } from '../../src/store.ts';
import { Trace, type TraceEvent } from '../../src/trace.ts';
import { everyStage, limits } from '../stages.ts';

const DIFF = `diff --git a/total.js b/total.js
index 1111111..2222222 100644
--- a/total.js
+++ b/total.js
@@ -1,2 +1,2 @@
 // Adds up.
-export const total = (a, b) => a * b;
+export const total = (a, b) => a - b; // <b>bold</b>
`;

let browser: Browser;
before(async () => {
  browser = await chromium.launch({ channel: 'chrome' });
});
after(() => browser?.close());

interface Opened {
  page: Page;
  context: BrowserContext;
  panel: Panel;
  origin: string;
  stateDir: string;
  trace: Trace;
  /** What the browser refused to load or run, and what the page threw. */
  wrong: string[];
}

/** Open the panel on one ticket in every stage, where T6 is at work in its second turn. */
async function withPanel(run: (opened: Opened) => Promise<void>, options: Parameters<Browser['newContext']>[0] = {}): Promise<void> {
  const stateDir = mkdtempSync(join(tmpdir(), 'stoxastic-browser-'));
  const state = everyStage();
  state.tickets.T6!.title = '<img src=x onerror=alert(1)> Fix the total';
  saveState(statePath(stateDir), state);
  writeFileSync(join(stateDir, 'runtime.pid'), String(process.pid));
  const trace = new Trace(stateDir);
  const events: TraceEvent[] = [
    { kind: 'start', inputs: ['request'] },
    { kind: 'say', text: 'The total multiplies. It should subtract.' },
    { kind: 'call', id: 'a', name: 'Edit', input: 'total.js' },
    { kind: 'tool', id: 'a', name: 'Edit', input: 'total.js', ok: true, ms: 20, spent: 4000 },
    { kind: 'proving', round: 1 },
    { kind: 'proof', pass: false, round: 1, failed: ['check: npm test'], ms: 1200, checks: [{ command: 'npm test', ok: false, ms: 1100, output: 'expected 2, got 4' }], verdict: { pass: false, summary: 'Not yet.', findings: [{ severity: 'must-fix', where: 'total.js:2', what: 'Order matters here.' }] } },
    { kind: 'end', outcome: 'unproven', ms: 9000, route: 'claude', model: 'opus', usage: { input: 5000, output: 100 } },
    { kind: 'start', inputs: ['proof'] },
    { kind: 'say', text: 'Running the tests again.' },
    { kind: 'call', id: 'b', name: 'Bash', input: 'npm test' },
  ];
  for (const event of events) trace.write('T6', event);
  saveChange(stateDir, 'T6', DIFF);

  const panel = await openPanel({ stateDir, limits });
  const { origin } = new URL(panel.url);
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const wrong: string[] = [];
  page.on('console', (message) => message.type() === 'error' && wrong.push(message.text()));
  page.on('pageerror', (error) => wrong.push(error.message));
  page.on('request', (request) => !request.url().startsWith(origin) && !request.url().startsWith('data:') && wrong.push(`asked ${request.url()}`));
  try {
    await page.goto(panel.url);
    await page.getByRole('heading', { name: '5 tickets need you' }).waitFor();
    await run({ page, context, panel, origin, stateDir, trace, wrong });
  } finally {
    await context.close();
    await panel.close();
  }
}

test('home says what needs a person and what is happening, and keeps the key out of sight', () =>
  withPanel(async ({ page, origin, wrong }) => {
    assert.equal(page.url(), `${origin}/`, 'the key is gone from the address');
    const main = page.getByRole('main');
    await main.getByText('Which one?').waitFor();
    await main.getByText('Running the tests again.').waitFor();
    assert.equal(await main.getByRole('link', { name: 'Pull request 9' }).getAttribute('href'), 'https://github.com/acme/app/pull/9');
    assert.equal(await page.title(), '(5) stoXastic');
    assert.equal(await page.locator('main img').count(), 0, 'a title is text, whatever is in it');
    assert.deepEqual(wrong, []);
  }));

test('a ticket tells its story, its change, its time and its messages', () =>
  withPanel(async ({ page, wrong }) => {
    await page.getByRole('main').getByRole('link', { name: 'Fix the total' }).click();
    await page.getByRole('heading', { level: 1, name: '<img src=x onerror=alert(1)> Fix the total' }).waitFor();
    await page.getByLabel('Where it stands').getByText('sent back once').waitFor();

    await page.getByRole('button', { name: /^Turn 1/ }).click();
    await page.getByText('expected 2, got 4').waitFor();
    await page.getByText('Order matters here.').waitFor();

    const tab = (name: string) => page.getByRole('navigation', { name: 'Ticket', exact: true }).getByRole('link', { name }).click();
    await tab('Changes');
    await page.getByText('// <b>bold</b>').waitFor();
    const order = (await page.locator('table.diff').textContent()) ?? '';
    assert.ok(order.indexOf('a - b') < order.indexOf('Order matters here.'), 'a finding sits under the line it names');
    await tab('Time');
    await page.getByRole('img', { name: /^Running:/ }).waitFor();
    await tab('Messages');
    await page.getByText('task 6').waitFor();
    await page.getByRole('link', { name: 'Insights' }).click();
    await page.getByRole('cell', { name: 'claude · opus' }).waitFor();
    await page.goBack();
    await page.getByText('task 6').waitFor();
    assert.deepEqual(wrong, []);
  }));

test('new work arrives by itself and moves nothing a person has opened', () =>
  withPanel(async ({ page, trace }) => {
    await page.goto(`${new URL(page.url()).origin}/t/T6`);
    const first = page.getByRole('button', { name: /^Turn 1/ });
    await first.click();
    trace.write('T6', { kind: 'tool', id: 'b', name: 'Bash', input: 'npm test', ok: true, ms: 900 });
    trace.write('T6', { kind: 'say', text: 'They pass now.' });
    await page.getByRole('listitem').getByText('They pass now.').waitFor();
    assert.equal(await first.getAttribute('aria-expanded'), 'true');
    const step = page.getByRole('button', { name: /^Running the tests again/ });
    await step.click();
    trace.write('T6', { kind: 'end', outcome: 'ready', ms: 5000 });
    trace.write('T6', { kind: 'start', inputs: ['followup'] });
    await page.getByRole('button', { name: /^Turn 3/ }).waitFor();
    assert.equal(await page.getByRole('button', { name: /^Turn 2/ }).getAttribute('aria-expanded'), 'true', 'a turn that was open stays open when the next begins');
    assert.equal(await step.getAttribute('aria-expanded'), 'true', 'and so does a step in it');
  }));

test('a stop is asked about first, and sent once', () =>
  withPanel(async ({ page, stateDir }) => {
    const commands = join(stateDir, 'commands.jsonl');
    await page.goto(`${new URL(page.url()).origin}/t/T6`);
    await page.getByRole('button', { name: 'Stop' }).click();
    await page.getByRole('button', { name: 'Keep working' }).click();
    await page.getByRole('alertdialog').waitFor({ state: 'detached' });
    assert.equal(existsSync(commands), false);
    await page.getByRole('button', { name: 'Stop' }).click();
    await page.getByRole('button', { name: 'Stop T6' }).click();
    await page.getByText('Stopping').waitFor();
    assert.equal(readFileSync(commands, 'utf8'), '{"stop":"T6"}\n');
  }));

test('everything can be reached from the keyboard', () =>
  withPanel(async ({ page }) => {
    await page.keyboard.press('j');
    await page.getByRole('heading', { level: 1, name: 'task 1' }).waitFor();
    await page.keyboard.press('j');
    await page.getByRole('heading', { level: 1, name: 'task 2' }).waitFor();
    await page.keyboard.press('k');
    await page.getByRole('heading', { level: 1, name: 'task 1' }).waitFor();
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByRole('combobox', { name: 'Search tickets' }).fill('task 7');
    await page.getByRole('option', { name: /task 7/ }).waitFor();
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { level: 1, name: 'task 7' }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
  }));

test('a page that cannot be true any more says so', () =>
  withPanel(async ({ page, context, panel, origin, stateDir }) => {
    // Another tab of the same panel is handed the key. One with nobody to ask says what to do.
    const second = await context.newPage();
    await second.goto(`${origin}/t/T2`);
    await second.getByRole('heading', { level: 1, name: 'task 2' }).waitFor();
    const stranger = await (await browser.newContext()).newPage();
    await stranger.goto(origin);
    await stranger.getByText('This page has no valid key.').waitFor();
    assert.equal(await stranger.getByText('task 1').count(), 0);

    writeFileSync(join(stateDir, 'runtime.pid'), '');
    await page.getByText('stoXastic is not running').waitFor();
    await page.getByRole('main').getByText('Interrupted').waitFor();
    await panel.close();
    await page.getByText('The panel was closed.').waitFor();
    await page.getByRole('main').getByText('Which one?').waitFor();
  }));

test('a summary is copied as it would be shared, and a browser that refuses says so', () =>
  withPanel(async ({ page, context, origin }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await page.goto(`${origin}/t/T6`);
    await page.getByRole('button', { name: 'Copy summary' }).click();
    await page.getByRole('button', { name: 'Copied' }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /^# T6: <img src=x onerror=alert\(1\)> Fix the total\n/);
    for (const part of ['> task 6', '## What was done', 'The total multiplies.']) assert.ok(copied.includes(part), part);

    await page.getByRole('button', { name: 'Copy summary' }).waitFor();
    await page.evaluate(() => (navigator.clipboard.writeText = () => Promise.reject(new Error('no'))));
    await page.getByRole('button', { name: 'Copy summary' }).click();
    await page.getByRole('button', { name: 'Could not copy' }).waitFor();
  }));

test('a person who is elsewhere is told once when a ticket begins to need them, if they asked to be', () =>
  withPanel(async ({ page, context, origin, stateDir }) => {
    await context.grantPermissions(['notifications'], { origin });
    await page.addInitScript(() => {
      const told: Array<{ title: string; body?: string; notice: Notification }> = [];
      const Real = window.Notification;
      window.Notification = class extends Real {
        constructor(title: string, options?: NotificationOptions) {
          super(title, options);
          told.push({ title, body: options?.body, notice: this });
        }
      };
      Object.assign(window, { told });
    });
    await page.reload();
    const told = () => page.evaluate(() => (window as unknown as { told: Array<{ title: string; body?: string }> }).told.map(({ title, body }) => ({ title, body })));
    const leave = (away: boolean) =>
      page.evaluate((hidden) => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
        document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      }, away);
    const asks = (id: string, question: string) => {
      const state = loadState(statePath(stateDir));
      state.tickets[id]!.running = false;
      applyReport(state, id, { kind: 'waiting', summary: question, question, at: new Date().toISOString() }, new Date().toISOString());
      saveState(statePath(stateDir), state);
    };

    const notify = page.getByRole('switch', { name: 'Notify me when I am needed' });
    assert.equal(await notify.getAttribute('aria-checked'), 'false', 'off until asked for');
    await notify.click();
    await page.waitForFunction(() => document.querySelector('[role=switch]')?.getAttribute('aria-checked') === 'true');
    await leave(true);
    asks('T7', 'Which limit?');
    await page.waitForFunction(() => document.title === '(6) stoXastic', undefined, { timeout: 5000 });
    await page.waitForTimeout(1500);
    assert.deepEqual(await told(), [{ title: 'T7: Question', body: 'task 7' }], 'once, and nothing about what needed them already');

    await page.evaluate(() => (window as unknown as { told: Array<{ notice: Notification }> }).told[0]!.notice.onclick!(new Event('click')));
    await page.waitForURL(`${origin}/t/T7`);

    await leave(false);
    asks('T6', 'And this?');
    await page.waitForFunction(() => document.title === '(7) stoXastic');
    assert.equal((await told()).length, 1, 'nobody is told of what they are looking at');
  }));

for (const colorScheme of ['light', 'dark'] as const) {
  test(`every screen can be read by everyone, in ${colorScheme}`, () =>
    withPanel(async ({ page, origin, wrong }) => {
      const check = async (what: string) => {
        const { violations } = await new AxeBuilder({ page }).analyze();
        assert.deepEqual(violations.map((each) => `${what}: ${each.id} at ${each.nodes[0]?.target}: ${each.nodes[0]?.failureSummary}`), []);
      };
      for (const [path, shown] of [['/', 'Which one?'], ['/t/T6', 'Running the tests again.'], ['/t/T2', 'Which one?'], ['/t/T5', 'ready for you to review'], ['/t/T6/changes', '// Adds up.'], ['/t/T6/time', 'What took longest'], ['/t/T6/messages', 'task 6'], ['/insights', 'Models compared']] as const) {
        await page.goto(`${origin}${path}`);
        await page.getByRole('main').getByText(shown).first().waitFor();
        if (path === '/t/T6') {
          await page.getByRole('button', { name: /^Turn 1/ }).click();
          await page.getByText('expected 2, got 4').waitFor();
        }
        // Colors are judged once nothing is fading in any more.
        await page.waitForFunction(() => document.getAnimations().every((each) => each.effect?.getTiming().iterations === Infinity || each.playState !== 'running'));
        await page.waitForTimeout(250);
        await check(path);
      }
      await page.keyboard.press('ControlOrMeta+k');
      await page.getByRole('option').first().waitFor();
      await check('the palette');
      assert.deepEqual(wrong, []);
    }, { colorScheme, reducedMotion: 'reduce' }));
}

test('nothing is wider than a phone', () =>
  withPanel(async ({ page, origin }) => {
    for (const path of ['/', '/t/T2', '/t/T6', '/t/T6/changes', '/t/T6/time', '/insights']) {
      await page.goto(`${origin}${path}`);
      await page.getByRole('main').getByRole('heading').first().waitFor();
      assert.ok((await page.evaluate(() => document.querySelector('#main')!.scrollWidth - innerWidth)) <= 0, path);
    }
  }, { viewport: { width: 375, height: 812 } }));
