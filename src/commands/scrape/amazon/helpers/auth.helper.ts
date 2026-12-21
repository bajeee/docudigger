import fs from 'node:fs/promises';
import path from 'node:path';
import { Page } from '../../../../classes/puppeteer.class';
import { AmazonSelectors } from '../../../../interfaces/selectors.interface';
import { AmazonDefinition } from '../../../../interfaces/amazon.interface';
import { isAllowedAmazonUrl } from './order.helper';
import { integerValue } from '../../../../helpers/config.helper';

const emailSelector = '#ap_email, #ap_email_login, input[name="email"]';
const passwordSelector = '#ap_password, input[name="password"]';
const otpSelector = '#cvf-input-code, #auth-mfa-otpcode, input[name="otpCode"], input[name="code"]';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function visible(page: Page, selector: string): Promise<boolean> {
  return page.evaluate(selector => Array.from(document.querySelectorAll(selector)).some(el => !!(el as HTMLElement).getClientRects().length), selector);
}

export async function waitForManualOtp(file: string, timeoutMs: number, logger: { info: (message: string) => unknown }): Promise<string> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.rm(file, { force: true }); // Do not reuse stale one-time codes.
  logger.info('Amazon requires manual verification. Provide a fresh code in the configured OTP file.');
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64) throw new Error('Invalid OTP file');
      const value = (await fs.readFile(file, 'utf8')).trim();
      await fs.unlink(file);
      if (!/^\d{4,10}$/.test(value)) throw new Error('Invalid OTP format');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await sleep(Math.min(500, Math.max(0, until - Date.now())));
  }
  throw new Error('Amazon verification timed out; no code was submitted');
}

async function submit(page: Page, selector: string, value: string): Promise<void> {
  const field = await page.waitForSelector(selector, { visible: true, timeout: 10000 });
  if (!field) throw new Error('Expected login field missing');
  await field.click({ clickCount: 3 });
  await page.keyboard.press('Backspace');
  await field.type(value);
  // Start the navigation waiter before submission. Both regular navigation and
  // same-document transitions are handled by the bounded state loop below.
  const navigation = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => null);
  await field.press('Enter');
  await navigation;
}

export async function login(
  page: Page, selectors: AmazonSelectors, options: { username: string; password: string },
  amazon: AmazonDefinition, logger: { info: (message: string) => unknown }, _command?: unknown
): Promise<boolean> {
  await page.goto(amazon.orderPage, { waitUntil: 'domcontentloaded' });
  let emailSent = false, passwordSent = false, otpAttempts = 0, redirected = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (!isAllowedAmazonUrl(page.url(), amazon.tld)) throw new Error('Unexpected non-Amazon authentication destination');
    if (await visible(page, selectors.captchaPage)) throw new Error('Amazon CAPTCHA requires manual sign-in; not automatically solved');
    if (await visible(page, selectors.authError)) throw new Error('Amazon rejected sign-in; check credentials manually');
    if (await visible(page, selectors.yearFilter + ', ' + selectors.orderCards)) {
      logger.info('Amazon order history reached');
      return true;
    }
    if (await visible(page, otpSelector)) {
      if (++otpAttempts > 2) throw new Error('Too many Amazon verification challenges');
      const file = process.env.AMAZON_OTP_FILE || path.resolve('./data/amazon-otp');
      const code = await waitForManualOtp(file, integerValue(process.env.AMAZON_OTP_TIMEOUT_SECONDS, 180, 10, 900) * 1000, logger);
      await submit(page, otpSelector, code);
      continue;
    }
    if (await visible(page, passwordSelector)) {
      if (passwordSent) throw new Error('Amazon did not accept password submission; manual sign-in required');
      if (!options.password) throw new Error('Amazon requires interactive sign-in; run setup amazon again');
      passwordSent = true;
      await submit(page, passwordSelector, options.password);
      continue;
    }
    if (await visible(page, emailSelector)) {
      if (emailSent) throw new Error('Amazon did not accept email submission');
      if (!options.password) throw new Error('Amazon requires interactive sign-in; run setup amazon again');
      if (!options.username) throw new Error('Amazon username is required for a fresh login');
      emailSent = true;
      await submit(page, emailSelector, options.username);
      continue;
    }
    // A successful login may land on the storefront instead of the order list.
    if (!redirected && (passwordSent || otpAttempts) && !/\/ap\//.test(new URL(page.url()).pathname)) {
      redirected = true;
      await page.goto(amazon.orderPage, { waitUntil: 'domcontentloaded' });
      continue;
    }
    await sleep(1000);
  }
  throw new Error('Order history not verified; Amazon may require an unsupported account selector, CAPTCHA or verification method');
}
