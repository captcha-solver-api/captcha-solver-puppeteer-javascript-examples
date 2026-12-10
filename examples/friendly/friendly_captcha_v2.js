import { pathToFileURL } from 'node:url';
import { CaptchaClient, Tasks } from '@captcha-solver-api/javascript-sdk';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

/**
 * This example solves Friendly Captcha v2 without a customer proxy on its official demo.
 * It blocks the widget SDK before navigation, extracts the site key from the page's JavaScript,
 * solves Tasks.FriendlyCaptchaTaskProxyless with CaptchaClient.solve(), logs the solution,
 * and confirms that the token is included in the demo form's data.
 *
 * To use another page, adapt SDK blocking, parameter extraction, callbacks, submission and
 * acceptance verification. Token injection and submission are site-specific.
 * You must inspect the target page and determine the correct way to pass the token yourself.
 *
 * How it works:
 * STEP-01 - Configure the official demo and create the SDK client.
 * STEP-02 - Launch Chromium and block the widget SDK before opening the demo.
 * STEP-03 - Extract the public site key from the demo's v2 configuration.
 * STEP-04 - Create one proxyless v2 task and wait for the SDK solution.
 * STEP-05 - Log the solution and put its token into the v2 response field.
 * STEP-06 - Confirm form delivery without claiming server acceptance.
 * STEP-07 - Handle errors and close Chromium.
 */

puppeteer.use(StealthPlugin());

/** Solve a task with the SDK and log the task ID returned by createTask(). */
function solveAndLogTaskId(solver, task) {
  const loggingSolver = Object.create(solver);
  loggingSolver.createTask = (...args) =>
    solver.createTask(...args).then((taskId) => {
      console.log('Task ID:', taskId);
      return taskId;
    });
  return loggingSolver.solve(task);
}

// STEP-01: Configure the official demo and create the SDK client.
const websiteURL =
  process.env.FRIENDLY_CAPTCHA_V2_TARGET_URL || 'https://friendlycaptcha.com/captcha-test/';
const solverTimeout = 300_000;
const client = new CaptchaClient({
  clientKey: process.env.CAPTCHA_API_KEY || 'YOUR_API_KEY',
  timeout: solverTimeout,
});

let browser;

/**
 * Solve Friendly Captcha v2 and deliver its token to the official demo form.
 * @param {import('puppeteer').Page} page Open Puppeteer page.
 * @param {CaptchaClient} solver Configured Captcha Solver client.
 * @returns {Promise<string>} Form-delivery confirmation, not server-side acceptance.
 */
export function solveCaptcha(page, solver = client) {
  // STEP-02: Block the SDK import, including when WP Rocket delays it until interaction.
  return (
    page
      .setRequestInterception(true)
      .then(() => {
        page.on('request', (request) => {
          // Another interceptor may already have continued or blocked this request.
          if (request.isInterceptResolutionHandled()) return;
          if (new URL(request.url()).pathname.includes('/@friendlycaptcha/sdk')) {
            return request.abort();
          }
          return request.continue();
        });
        return page.goto(process.env.FRIENDLY_CAPTCHA_V2_TARGET_URL || websiteURL, {
          waitUntil: 'domcontentloaded',
        });
      })
      // STEP-03: Read the site key from the inline createWidget configuration, not from .env.
      .then(() => page.waitForSelector('#frcMount'))
      .then(() =>
        page.evaluate(() => {
          const mount = document.querySelector('#frcMount');
          const config = [...document.scripts].find(
            (script) =>
              script.textContent.includes('new FriendlyCaptchaSDK') &&
              script.textContent.includes('createWidget'),
          );
          if (!config) throw new Error('The demo v2 configuration could not be extracted.');
          if (!mount.closest('form')) throw new Error('The Friendly Captcha demo form is missing.');
          if (window.frcWidget) throw new Error('The Friendly Captcha widget SDK was not blocked.');
          const websiteKey = config.textContent.match(/\bsitekey\s*:\s*["'](?<key>[^"']+)["']/)
            ?.groups?.key;
          if (!websiteKey) throw new Error('The demo v2 configuration could not be extracted.');
          return { websiteURL: location.href, websiteKey };
        }),
      )
      // STEP-04: The SDK owns task creation and polling; v1 and customer proxies are not used.
      .then((params) => {
        const task = new Tasks.FriendlyCaptchaTaskProxyless({
          websiteURL: params.websiteURL,
          websiteKey: params.websiteKey,
          version: 'v2',
        });
        return solveAndLogTaskId(solver, task);
      })
      // STEP-05: Log the complete solution and deliver the token to the configured v2 field.
      .then((solution) => {
        console.log('Solution:', solution);
        if (typeof solution.token !== 'string' || !solution.token) {
          throw new Error('Captcha Solver returned an empty Friendly Captcha token.');
        }
        return page.evaluate((token) => {
          const mount = document.querySelector('#frcMount');
          const form = mount?.closest('form');
          if (!form) throw new Error('The Friendly Captcha demo form is missing.');
          if (window.frcWidget) throw new Error('The Friendly Captcha widget SDK was not blocked.');
          const name = mount.getAttribute('data-form-field-name') || 'frc-captcha-response';
          let field = [...form.querySelectorAll('input, textarea')].find(
            (input) => input.name === name,
          );
          if (!field) {
            // Blocking the SDK also prevents it from creating the usual hidden v2 input.
            field = document.createElement('input');
            field.type = 'hidden';
            field.name = name;
            form.appendChild(field);
          }
          field.value = token;
          field.dispatchEvent(new Event('input', { bubbles: true }));
          field.dispatchEvent(new Event('change', { bubbles: true }));

          // STEP-06: The demo cancels submission and has no server-side token verification.
          // Its simulated success UI does not prove that the supplied token is valid.
          // This checks form delivery only. A real integration must check its backend's
          // siteverify result using the website owner's Friendly Captcha API key.
          const values = new window.FormData(form).getAll(name);
          return values.length === 1 && values.at(0) === token;
        }, solution.token);
      })
      .then((delivered) => {
        if (!delivered)
          throw new Error('The Friendly Captcha v2 token is missing from the form data.');
        return 'Friendly Captcha v2 token delivered to the form; server acceptance is not checked';
      })
  );
}

/** Launch Chromium and run the complete standalone Friendly Captcha v2 example. */
export function main() {
  return (
    puppeteer
      .launch({ headless: process.env.HEADLESS === 'true' })
      .then((instance) => {
        browser = instance;
        return browser.newPage();
      })
      .then((page) => solveCaptcha(page))
      .then((message) => console.log(`Page confirmation: ${message}`))
      // STEP-07: Always close Chromium and let callers report failures.
      .finally(() => browser?.close())
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
