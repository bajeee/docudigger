import { Flags } from '@oclif/core';
import { DateTime } from 'luxon';
import { ElementHandle, Page } from 'puppeteer';
import fs from 'node:fs';
import path from 'node:path';
import { ScrapeCommand } from '../../../classes/scrape-command.class';
import { InvoiceStatus } from '../../../enums/invoice-status.enum';
import { AmazonDefinition } from '../../../interfaces/amazon.interface';
import { Invoice } from '../../../interfaces/invoice.interface';
import { Scrape } from '../../../interfaces/scrape.interface';
import { login } from './helpers/auth.helper';
import { fetchPdf, validPdf } from './helpers/file.helper';
import { getOrderId, invoiceLinks, isAllowedAmazonUrl, parseOrderDate, scanningYears, yearPageUrl } from './helpers/order.helper';
import { amazonSelectors as selectors } from './helpers/selectors.helper';
import { mailConfig, MailDispatcher } from '../../../mail/dispatcher';
import { atomicWrite, integerValue, secret, sha256 } from '../../../helpers/config.helper';

const allowedTlds = ['de', 'com', 'co.uk', 'fr', 'it', 'es', 'nl', 'pl', 'se', 'com.be', 'ca', 'com.au', 'co.jp'];
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Link = { href: string; label: string };
type Known = Record<string, { file: string; hash: string; checkedAt: string }>;

export default class Amazon extends ScrapeCommand<typeof Amazon> {
  public pluginName = 'amazon';
  static description = 'Download and optionally email invoices from Amazon order history';
  static flags = {
    username: Flags.string({ char: 'u', description: 'Amazon username', env: 'AMAZON_USERNAME' }),
    password: Flags.string({ char: 'p', description: 'Amazon password', env: 'AMAZON_PASSWORD' }),
    tld: Flags.string({ char: 't', default: 'de', env: 'AMAZON_TLD' }),
    yearFilter: Flags.integer({ description: 'Scan only this entire year (backfill)', env: 'AMAZON_YEAR_FILTER' }),
    pageFilter: Flags.integer({ description: 'Test only a single page, numbered from 1', env: 'AMAZON_PAGE_FILTER' }),
    lookbackDays: Flags.integer({ default: 90, description: 'Recheck orders placed within this many days', env: 'AMAZON_LOOKBACK_DAYS' }),
    maxPages: Flags.integer({ default: 500, description: 'Fail if a year exceeds this page safety limit', env: 'AMAZON_MAX_PAGES' })
  };

  private currentPage: Page;
  private definition: AmazonDefinition;
  private filterName = 'timeFilter';
  private known: Known = {};
  private knownPath: string;
  private failures = 0;
  private readonly processedOrders: Scrape[] = [];

  public async run(): Promise<void> {
    const tld = this.flags.tld;
    if (!allowedTlds.includes(tld)) throw new Error('Unsupported or invalid AMAZON_TLD');
    const config = mailConfig();
    const stateDir = path.resolve(process.env.DOCUDIGGER_STATE_DIR || this.flags.fileDestinationFolder);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.knownPath = path.join(stateDir, 'invoice-sources.json');
    if (fs.existsSync(this.knownPath)) {
      this.known = JSON.parse(fs.readFileSync(this.knownPath, 'utf8')) as Known;
      if (!this.known || typeof this.known !== 'object' || Array.isArray(this.known)) throw new Error('Invalid invoice-source journal');
    }
    const mailer = config ? new MailDispatcher(config, this.flags.fileDestinationFolder, path.join(stateDir, 'mail-journal.json'), this.logger) : undefined;
    let succeeded = false;
    let problem: Error | undefined;
    try {
      if (this.flags.pageFilter !== undefined) integerValue(this.flags.pageFilter, 1, 1, 100000);
      if (this.flags.yearFilter !== undefined) integerValue(this.flags.yearFilter, 2026, 1995, DateTime.now().year);
      integerValue(this.flags.lookbackDays, 90, 1, 3650);
      integerValue(this.flags.maxPages, 500, 1, 100000);
      this.definition = {
        tld, loginPage: `https://www.amazon.${tld}/ap/signin`,
        orderPage: `https://www.amazon.${tld}/your-orders/orders`
      };
      this.currentPage = await this.newPage();
      const configuredUsername = secret('AMAZON_USERNAME');
      const configuredPassword = secret('AMAZON_PASSWORD');
      const username = this.flags.username || configuredUsername;
      const password = this.flags.password || configuredPassword;
      if (!username) throw new Error('Amazon username is required to bind this data volume to an account');
      // Keep profile, invoices and recipient journal isolated per Amazon account.
      const accountFile = path.join(stateDir, 'account.json');
      const accountKey = sha256(tld + '\n' + username.trim().toLowerCase());
      if (fs.existsSync(accountFile)) {
        const account = JSON.parse(fs.readFileSync(accountFile,'utf8'));
        if (account.key !== accountKey) throw new Error('Amazon account changed; use a different data volume and profile');
      }
      if (!await login(this.currentPage, selectors, { username, password }, this.definition, this.logger)) throw new Error('Login failed');
      if (!fs.existsSync(accountFile)) atomicWrite(accountFile, JSON.stringify({ key: accountKey }, null, 2));
      this.definition.lang = await this.currentPage.$eval('html', el => el.lang || 'de-DE');
      const available = await this.getPossibleYears();
      const today = DateTime.now();
      const years = scanningYears(available, today, this.flags.onlyNew, this.flags.lookbackDays, this.flags.yearFilter);
      if (!years.length) throw new Error('No matching order-history years; check Amazon layout and filter');
      for (const year of years) {
        await this.processYear(year, this.flags.onlyNew && !this.flags.yearFilter ? today.minus({ days: this.flags.lookbackDays }).toISODate() : undefined);
      }
      succeeded = this.failures === 0;
      if (!succeeded) problem = new Error(`${this.failures} order(s) or invoice(s) failed; will be checked again`);
    } catch (error) {
      // Do not log raw URLs or browser exceptions containing signed URLs/credentials.
      problem = error instanceof Error ? error : new Error('Amazon scrape failed');
      this.logger.error('Amazon scrape did not complete successfully. Check login, filters and site layout.');
    } finally {
      try { await this.closeBrowser(); } catch { this.logger.warn('Browser did not close cleanly'); }
      try { this.writeProcessFile(this.processedOrders, succeeded); } catch { problem = new Error('Failed to write process.json'); }
      if (mailer) {
        try {
          const result = await mailer.flush(succeeded);
          this.logger.info(`Mail: ${result.sent} accepted, ${result.failed} pending, ${result.baselined} baseline`);
          if (result.failed) problem = new Error('Some SMTP deliveries remain pending');
        } catch { problem = new Error('Mail journal or SMTP dispatch failed; pending invoices stay on disk'); }
      }
      this.logger.info(`Scrape checked ${this.processedOrders.length} orders; status: ${succeeded ? 'complete' : 'incomplete'}`);
    }
    if (problem) {
      // Print a short safe diagnosis rather than a stack trace containing URLs.
      const msg = problem.message;
      const safe = /^(Amazon verification timed out|Amazon requires|Amazon CAPTCHA|Amazon rejected|Amazon did not accept|Amazon password is required|Amazon username is required|Amazon account changed|Order history not verified|Too many Amazon verification|No matching order-history|Invalid integer|Invalid invoice-source|Some SMTP|Mail journal|Failed to write process|\d+ order\(s\)|Page safety limit|Unexpected|Invalid order date)/.test(msg);
      const diagnosis = safe ? msg : 'Invoice check failed (navigation, layout or storage error); retry on next run';
      this.logger.error(diagnosis);
      throw new Error(diagnosis);
    }
  }

  private async getPossibleYears(): Promise<number[]> {
    const years = await this.currentPage.$eval(selectors.yearFilter, el => {
      const field = el as HTMLSelectElement;
      return { name: field.name, values: Array.from(field.options).map(opt => opt.value) };
    });
    this.filterName = years.name === 'orderFilter' ? 'orderFilter' : 'timeFilter';
    if (this.filterName === 'orderFilter') this.definition.orderPage = `https://www.amazon.${this.definition.tld}/gp/css/order-history`;
    const available = years.values.map(value => /^year-(\d{4})$/.exec(value)?.[1]).filter(Boolean).map(Number);
    return available;
  }

  private async goToYearPage(year: number, index: number): Promise<void> {
    await this.currentPage.goto(yearPageUrl(this.definition.orderPage, year, index, this.filterName), { waitUntil: 'domcontentloaded' });
    if (!isAllowedAmazonUrl(this.currentPage.url(), this.definition.tld) || /\/ap\//.test(new URL(this.currentPage.url()).pathname)) throw new Error('Unexpected authentication challenge while scanning');
    if (await this.currentPage.$(selectors.captchaPage)) throw new Error('Amazon CAPTCHA requires manual sign-in; not automatically solved');
    await this.currentPage.waitForSelector(selectors.yearFilter, { timeout: this.selectorWaitTimeout });
  }

  private async processYear(year: number, cutoff?: string): Promise<void> {
    let index = this.flags.pageFilter ? this.flags.pageFilter - 1 : 0;
    let pages = 0;
    const fingerprints = new Set<string>();
    while (true) {
      if (++pages > this.flags.maxPages) throw new Error('Page safety limit reached; increase AMAZON_MAX_PAGES for this account');
      await this.goToYearPage(year, index);
      const cards = await this.currentPage.$$(selectors.orderCards);
      if (!cards.length) {
        // An empty result should not be silently interpreted as success on an unknown layout.
        const empty = await this.currentPage.evaluate(() => /keine bestellungen|keine bestellung|no orders|haven.t placed any orders|did not place any orders/i.test(document.body.innerText));
        if (!empty) { this.failures++; this.logger.warn('No recognized order cards; possible changed Amazon layout'); }
        return;
      }
      const signature = await this.currentPage.$$eval(selectors.orderCards, els => els.map(el => el.textContent?.trim().slice(0, 1000)).join('|'));
      const fingerprint = sha256(signature);
      if (fingerprints.has(fingerprint)) throw new Error('Unexpected repeated order page; stopping to avoid a pagination loop');
      fingerprints.add(fingerprint);
      this.logger.info(`Checking Amazon year ${year}, page ${index + 1} (${cards.length} orders)`);
      for (const card of cards) {
        try { await this.processOrder(card, cutoff); }
        catch {
          this.failures++;
          this.logger.warn('An order could not be fully processed; will recheck next run');
        }
      }
      if (this.flags.pageFilter) return;
      const hasNext = await this.currentPage.evaluate(() => {
        const last = document.querySelector('ul.a-pagination li.a-last');
        if (last) return !last.classList.contains('a-disabled') && last.getAttribute('aria-disabled') !== 'true' && Boolean(last.querySelector('a[href]'));
        return Boolean(document.querySelector('a[rel="next"], .a-pagination a[aria-label*="Weiter"], .a-pagination a[aria-label*="Next"]'));
      });
      if (!hasNext) return;
      index++;
      await delay(500);
    }
  }

  private async processOrder(card: ElementHandle<Element>, cutoff?: string): Promise<void> {
    const details = await card.evaluate((element, s) => {
      const el = element as HTMLElement;
      const trigger = el.querySelector(s.invoiceSpans);
      const links = Array.from(el.querySelectorAll<HTMLAnchorElement>(s.invoiceLinks)).map(a => ({ href: a.href, label: (a.innerText || a.textContent || '') + ' ' + (a.getAttribute('aria-label') || '') }));
      const numberTexts = Array.from(el.querySelectorAll(s.orderNr)).map(node => node.textContent || '');
      const dates = Array.from(el.querySelectorAll(s.orderDate)).map(node => node.textContent || '');
      return { orderText: numberTexts.join(' '), triggerHref: trigger?.getAttribute('href') || '', hasTrigger: Boolean(trigger), dates, links };
    }, selectors);
    const orderNumber = getOrderId(details.triggerHref) || getOrderId(details.orderText) || getOrderId(details.links.map(link => link.href).join(' '));
    if (!details.hasTrigger && !details.links.length) return; // Canceled/undelivered/digital order without invoice.
    if (!orderNumber) throw new Error('Missing order number');
    const rawDate = details.dates.find(date => parseOrderDate(date, this.definition.lang));
    const date = rawDate ? parseOrderDate(rawDate, this.definition.lang) : undefined;
    if (cutoff && date && date < cutoff) return;
    if (!date) this.logger.warn('Order date could not be interpreted; including order for safety');
    const order: Scrape = { number: orderNumber, date: date || 'unknown-date', datePlain: rawDate || '', invoices: [] };
    this.processedOrders.push(order);
    let links = details.links;
    if (details.hasTrigger) {
      try {
        await this.closePopover();
        const trigger = await card.$(selectors.invoiceSpans);
        if (!trigger) throw new Error('Invoice trigger disappeared');
        await trigger.click();
        await this.currentPage.waitForFunction(sel => Array.from(document.querySelectorAll(sel)).some(el => {
          const node = el as HTMLElement;
          return node.getClientRects().length > 0 && node.getAttribute('aria-hidden') !== 'true';
        }), { timeout: this.selectorWaitTimeout }, selectors.popover);
        // Wait for either actual download links or a rendered list/explicit unavailability,
        // not an unrelated previously opened indexed popover.
        try {
          await this.currentPage.waitForFunction((popoverSel, linksSel) => Array.from(document.querySelectorAll(popoverSel)).some(el =>
            (el as HTMLElement).getClientRects().length > 0 && (el.querySelector(linksSel) ||
              /keine rechnung|rechnung.+nicht verfügbar|noch nicht verfügbar|no invoice|not available|request invoice|rechnung anfordern/i.test((el as HTMLElement).innerText))), { timeout: this.selectorWaitTimeout }, selectors.popover, selectors.invoiceLinks);
        } catch { /* Inspect visible popover even if no invoice; distinguish unknown layout below. */ }
        const pop = await this.currentPage.evaluate((popoverSel, linksSel) => {
          const popover = Array.from(document.querySelectorAll<HTMLElement>(popoverSel)).filter(e => e.getClientRects().length > 0 && e.getAttribute('aria-hidden') !== 'true').pop();
          if (!popover) return { links: [], text: '', found: false };
          return { found: true, text: popover.innerText, links: Array.from(popover.querySelectorAll<HTMLAnchorElement>(linksSel)).map(a => ({
            href: a.href, label: (a.innerText || a.textContent || '') + ' ' + (a.getAttribute('aria-label') || '')
          })) };
        }, selectors.popover, selectors.invoiceLinks);
        links = [...links, ...pop.links];
        if (!pop.links.length && !details.links.length && !/keine rechnung|rechnung.+nicht verfügbar|noch nicht verfügbar|no invoice|not available|request invoice|rechnung anfordern|bestellübersicht|order summary/i.test(pop.text)) {
          throw new Error('No recognized invoice links in popover; layout may have changed');
        }
      } finally { await this.closePopover(); }
    }
    for (const url of invoiceLinks(links, this.definition.tld)) {
      const invoice: Invoice = { url, status: InvoiceStatus.determined };
      order.invoices.push(invoice);
      try { await this.retrieveInvoice(order, invoice); }
      catch { this.failures++; this.logger.warn('Invoice download/storage failed; will retry next run'); }
    }
  }

  private async closePopover(): Promise<void> {
    const visible = await this.currentPage.evaluate(sel => Array.from(document.querySelectorAll<HTMLElement>(sel)).some(el => !!el.getClientRects().length && el.getAttribute('aria-hidden') !== 'true'), selectors.popover);
    if (!visible) return;
    await this.currentPage.keyboard.press('Escape');
    try {
      await this.currentPage.waitForFunction(sel => !Array.from(document.querySelectorAll<HTMLElement>(sel)).some(el => !!el.getClientRects().length && el.getAttribute('aria-hidden') !== 'true'), { timeout: 2000 }, selectors.popover);
    } catch {
      const close = await this.currentPage.$('.a-popover[aria-hidden="false"] .a-button-close, .a-popover[aria-hidden="false"] button[aria-label="Schließen"]');
      if (close) await close.click();
      await this.currentPage.waitForFunction(sel => !Array.from(document.querySelectorAll<HTMLElement>(sel)).some(el => !!el.getClientRects().length && el.getAttribute('aria-hidden') !== 'true'), { timeout: 3000 }, selectors.popover);
    }
  }

  private async retrieveInvoice(order: Scrape, invoice: Invoice): Promise<void> {
    const key = sha256(order.number + '\n' + invoice.url); // no signed URL persisted
    const cached = this.known[key];
    const recheckDays = integerValue(process.env.AMAZON_RECHECK_KNOWN_DAYS, 7, 0, 365);
    if (cached && Date.now() - Date.parse(cached.checkedAt) < recheckDays * 86400000) {
      const root = path.resolve(this.flags.fileDestinationFolder);
      const file = path.resolve(cached.file);
      if (file.startsWith(root + path.sep) && fs.existsSync(file)) {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 25 * 1024 * 1024) {
          const data = fs.readFileSync(file);
          if (validPdf(data) && sha256(data) === cached.hash) {
            invoice.path = file; invoice.status = InvoiceStatus.skipped; return;
          }
        }
      }
    }
    await delay(250);
    const buffer = await fetchPdf(this.currentPage, invoice.url, this.definition.tld, 60000);
    const file = this.fileHandler.save(invoice, order, buffer);
    this.known[key] = { file, hash: sha256(buffer), checkedAt: new Date().toISOString() };
    atomicWrite(this.knownPath, JSON.stringify(this.known, null, 2));
  }
}
