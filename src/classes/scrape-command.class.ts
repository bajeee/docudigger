import { Command, Flags, Interfaces } from '@oclif/core';
import fs from 'node:fs';
import path from 'node:path';
import { BaseCommand, BaseFlags } from './base.class';
import { Browser, Page, Puppeteer } from './puppeteer.class';
import { isRunningInDocker } from '../helpers/process.helper';
import { FileHandler } from '../commands/scrape/amazon/helpers/file.helper';
import { Scrape } from '../interfaces/scrape.interface';
import { atomicWrite, integerValue } from '../helpers/config.helper';

export type ScrapeFlags<T extends typeof Command> = Interfaces.InferredFlags<(typeof ScrapeCommand)['baseFlags'] & T['flags']> & BaseFlags<T>;
export type ScrapeArgs<T extends typeof Command> = Interfaces.InferredArgs<T['args']>;

export abstract class ScrapeCommand<T extends typeof Command> extends BaseCommand<T> {
  private browser?: Browser;
  public selectorWaitTimeout = integerValue(process.env.AMAZON_SELECTOR_TIMEOUT_MS, 15000, 1000, 120000);
  protected flags!: ScrapeFlags<T>;
  static baseFlags = {
    ...super.baseFlags,
    subFolderForPages: Flags.boolean({ description: 'Store in provider subfolder', env: 'SUBFOLDER_FOR_PAGES', allowNo: true, default: true }),
    fileDestinationFolder: Flags.string({ default: './data/invoices', description: 'Invoice destination directory', env: 'FILE_DESTINATION_FOLDER' }),
    fileFallbackExentension: Flags.string({ default: '.pdf', description: 'Legacy extension flag; only verified PDF files are stored', env: 'FILE_FALLBACK_EXTENSION' }),
    onlyNew: Flags.boolean({ description: 'Scan rolling recent-order window, deduplicate by PDF hash', env: 'ONLY_NEW', allowNo: true, default: true })
  };
  public processJsonFile: string;
  public fileHandler: FileHandler<T>;

  public async init(): Promise<void> {
    await super.init();
    this.fileHandler = new FileHandler(this.logger, this.flags, this.pluginName);
    this.processJsonFile = path.resolve(process.env.DOCUDIGGER_STATE_DIR || this.flags.fileDestinationFolder, 'process.json');
  }
  protected async initFlags() {
    const { flags } = await this.parse({ flags: this.ctor.flags, baseFlags: (super.ctor as typeof ScrapeCommand).baseFlags, args: this.ctor.args, strict: this.ctor.strict });
    this.flags = flags as ScrapeFlags<T>;
  }
  public async newPage(): Promise<Page> {
    if (!this.browser) {
      const inDocker = isRunningInDocker() || process.env.DOCUDIGGER_DOCKER === 'true';
      // Use Chromium's own current user agent. Do not impersonate an obsolete browser.
      this.browser = await new Puppeteer(this.flags.debug, ['--window-size=1920,1080', '--disable-dev-shm-usage', ...(inDocker ? ['--no-sandbox', '--disable-setuid-sandbox'] : [])], inDocker).setup();
    }
    const page = await this.browser.newPage();
    page.setDefaultTimeout(this.selectorWaitTimeout);
    page.setDefaultNavigationTimeout(integerValue(process.env.AMAZON_NAVIGATION_TIMEOUT_MS, 60000, 1000, 180000));
    return page;
  }
  public async closeBrowser() {
    const browser = this.browser;
    this.browser = undefined;
    if (browser) await browser.close();
  }
  public writeProcessFile(documents: Scrape[], succeeded: boolean): void {
    // Latest run only; the mail journal and files are the persistent deduplication
    // state. Do not store signed invoice URLs or authentication tokens.
    const value = {
      [this.pluginName]: { lastRun: new Date().toISOString(), succeeded,
        scrapes: documents.map(order => ({ ...order, invoices: order.invoices.map(({ status, path }) => ({ status, path })) })) }
    };
    fs.mkdirSync(path.dirname(this.processJsonFile), { recursive: true, mode: 0o700 });
    atomicWrite(this.processJsonFile, JSON.stringify(value, null, 2));
  }
}
