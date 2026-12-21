import fs from 'node:fs';
import path from 'node:path';
import { Page } from 'puppeteer';
import { atomicWrite, sha256 } from '../helpers/config.helper';
import { AmazonDefinition } from '../interfaces/amazon.interface';
import { amazonSelectors } from '../commands/scrape/amazon/helpers/selectors.helper';
import { isAllowedAmazonUrl } from '../commands/scrape/amazon/helpers/order.helper';

const allowedTlds = ['de', 'com', 'co.uk', 'fr', 'it', 'es', 'nl', 'pl', 'se', 'com.be', 'ca', 'com.au', 'co.jp'];

export function amazonDefinition(tld: string): AmazonDefinition {
  if (!allowedTlds.includes(tld)) throw new Error('Unsupported or invalid AMAZON_TLD');
  return { tld, loginPage: `https://www.amazon.${tld}/ap/signin`, orderPage: `https://www.amazon.${tld}/your-orders/orders` };
}

function accountKey(tld: string, username: string): string {
  return sha256(tld + '\n' + username.trim().toLowerCase());
}

export function checkAccount(state: string, tld: string, username: string): void {
  const file = path.join(state, 'account.json');
  if (fs.existsSync(file)) {
    const account = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (account.key !== accountKey(tld, username)) throw new Error('Amazon account changed; use a different data volume and profile');
  }
}

export function bindAccount(state: string, tld: string, username: string): void {
  checkAccount(state, tld, username);
  const file = path.join(state, 'account.json');
  if (!fs.existsSync(file)) atomicWrite(file, JSON.stringify({ key: accountKey(tld, username) }, null, 2));
}

/** No credential collection, form filling, CAPTCHA handling or cookie export. */
export async function waitForInteractiveOrderHistory(page: Page, definition: AmazonDefinition, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (page.isClosed()) throw new Error('Amazon login browser was closed');
    if (isAllowedAmazonUrl(page.url(), definition.tld)) {
      const pathname = new URL(page.url()).pathname;
      if (/^(\/your-orders\/orders|\/gp\/css\/order-history)\/?$/.test(pathname)) {
        // A visible, recognized order-history filter is much stronger evidence
        // than a successful navigation, which can still be a sign-in challenge.
        const verified = await page.evaluate(({ filter, captcha, error }) => {
          const visible = (s: string) => Array.from(document.querySelectorAll(s)).some(el => !!(el as HTMLElement).getClientRects().length);
          return visible(filter) && !visible(captcha) && !visible(error);
        }, { filter: amazonSelectors.yearFilter, captcha: amazonSelectors.captchaPage, error: amazonSelectors.authError }).catch(() => false);
        if (verified) return;
      }
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(500, Math.max(0, deadline - Date.now()))));
  }
  throw new Error('Amazon interactive login timed out; order history was not verified');
}
