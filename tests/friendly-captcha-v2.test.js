import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import { CaptchaClient } from '@captcha-solver-api/javascript-sdk';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { solveCaptcha } from '../examples/friendly/friendly_captcha_v2.js';

puppeteer.use(StealthPlugin());

let server;
let browser;
let baseUrl;
let tasks = [];
let endpoints = [];
let sdkRequests = 0;
let responseMode = 'ready';

/** Render the official demo's programmatic v2 initialization with synthetic values. */
function fixture(path) {
  const fieldName = path === '/custom' ? 'custom-v2-response' : 'frc-captcha-response';
  const field = ['/custom', '/disabled'].includes(path)
    ? `<input type="hidden" name="${fieldName}" value="old" ${path === '/disabled' ? 'disabled' : ''}>`
    : '';
  const mount = `<div id="frcMount" data-form-field-name="${fieldName}"></div>`;
  const form = path === '/no-form' ? mount : `<form>${mount}${field}</form>`;
  return `${form}<script>
    window.captchaEvents = [];
    window.simulationStarted = false;
    window.setCaptchaMode = () => { window.simulationStarted = true; };
    for (const name of ['input', 'change']) document.addEventListener(name, () => captchaEvents.push(name));
    ${path === '/loaded' ? 'window.frcWidget = {};' : ''}
  </script><script type="module">
    import { FriendlyCaptchaSDK } from '/npm/@friendlycaptcha/sdk@0.1/+esm';
    const sdk = new FriendlyCaptchaSDK();
    sdk.createWidget({element: document.getElementById('frcMount'),
      ${path === '/missing-key' ? '' : 'sitekey: "captured-fixture-v2-key"'}
    });
  </script>`;
}

before(async () => {
  server = createServer(async (req, res) => {
    if (req.url.startsWith('/npm/@friendlycaptcha/sdk')) {
      sdkRequests += 1;
      res.setHeader('Content-Type', 'text/javascript');
      res.end('export class FriendlyCaptchaSDK { createWidget() { window.frcWidget = {}; } }');
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Content-Type', 'text/html');
      res.end(fixture(req.url));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    assert.equal(payload.clientKey, 'fixture-key');
    assert.match(req.headers['x-sdk'], /^javascript-sdk\//);
    endpoints.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/createTask') {
      tasks.push(payload.task);
      res.end(
        JSON.stringify(
          responseMode === 'api-error'
            ? {
                errorId: 1,
                errorCode: 'ERROR_CAPTCHA_UNSOLVABLE',
                errorDescription: 'Synthetic failure',
              }
            : { errorId: 0, taskId: 42 },
        ),
      );
    } else {
      assert.equal(req.url, '/getTaskResult');
      assert.equal(payload.taskId, 42);
      const token =
        responseMode === 'empty' ? '' : responseMode === 'invalid' ? 123 : 'fixture-token';
      res.end(JSON.stringify({ errorId: 0, status: 'ready', solution: { token } }));
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({
    headless: true,
    args: process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox'] : [],
  });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

/** Run the real example and installed SDK against local page/API fixtures only. */
async function run(path = '/', mode = 'ready') {
  tasks = [];
  endpoints = [];
  sdkRequests = 0;
  responseMode = mode;
  const originalURL = process.env.FRIENDLY_CAPTCHA_V2_TARGET_URL;
  process.env.FRIENDLY_CAPTCHA_V2_TARGET_URL = baseUrl + path;
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  const solver = new CaptchaClient({
    clientKey: 'fixture-key',
    baseUrl,
    timeout: 3000,
    pollingInterval: 1,
  });
  try {
    const message = await solveCaptcha(page, solver);
    const state = await page.evaluate(() => ({
      values: [...new window.FormData(document.querySelector('form')).values()],
      events: window.captchaEvents,
      widgetLoaded: Boolean(window.frcWidget),
      simulationStarted: window.simulationStarted,
      fields: document.querySelectorAll('input').length,
    }));
    return { message, state };
  } finally {
    if (originalURL === undefined) delete process.env.FRIENDLY_CAPTCHA_V2_TARGET_URL;
    else process.env.FRIENDLY_CAPTCHA_V2_TARGET_URL = originalURL;
    await page.close();
  }
}

test('Friendly v2 blocks the SDK before navigation and sends exactly one proxyless task', async () => {
  const { message, state } = await run();
  assert.deepEqual(tasks, [
    {
      type: 'FriendlyCaptchaTaskProxyless',
      websiteURL: baseUrl + '/',
      websiteKey: 'captured-fixture-v2-key',
      version: 'v2',
    },
  ]);
  assert.deepEqual(endpoints, ['/createTask', '/getTaskResult']);
  assert.equal(sdkRequests, 0);
  assert.deepEqual(state, {
    values: ['fixture-token'],
    events: ['input', 'change'],
    widgetLoaded: false,
    simulationStarted: false,
    fields: 1,
  });
  assert.equal(
    message,
    'Friendly Captcha v2 token delivered to the form; server acceptance is not checked',
  );
});

test('Friendly v2 reuses an existing response field with a custom name', async () => {
  const { state } = await run('/custom');
  assert.deepEqual(state.values, ['fixture-token']);
  assert.equal(state.fields, 1);
  assert.deepEqual(state.events, ['input', 'change']);
});

test('Friendly v2 rejects a changed configuration before creating a task', async () => {
  await assert.rejects(run('/missing-key'), /configuration could not be extracted/);
  assert.deepEqual(tasks, []);
});

test('Friendly v2 rejects a missing form before creating a task', async () => {
  await assert.rejects(run('/no-form'), /demo form is missing/);
  assert.deepEqual(tasks, []);
});

test('Friendly v2 refuses an already loaded widget before creating a task', async () => {
  await assert.rejects(run('/loaded'), /widget SDK was not blocked/);
  assert.deepEqual(tasks, []);
});

test('Friendly v2 propagates SDK errors without replacement tasks', async () => {
  await assert.rejects(run('/', 'api-error'), /ERROR_CAPTCHA_UNSOLVABLE/);
  assert.equal(tasks.length, 1);
  assert.deepEqual(endpoints, ['/createTask']);
});

for (const mode of ['empty', 'invalid']) {
  test(`Friendly v2 rejects an ${mode} token`, async () => {
    await assert.rejects(run('/', mode), /empty Friendly Captcha token/);
    assert.equal(tasks.length, 1);
  });
}

test('Friendly v2 fails when the response field is excluded from form submission', async () => {
  await assert.rejects(run('/disabled'), /token is missing from the form data/);
  assert.equal(tasks.length, 1);
});
