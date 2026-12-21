import { Command, Flags } from '@oclif/core';
import { Puppeteer, Browser } from '../../classes/puppeteer.class';
import { amazonDefinition, checkAccount, bindAccount, waitForInteractiveOrderHistory } from '../../setup/amazon-session';
import { setupSecret, storeSetupSecret, stateDirectory, integerValue } from '../../helpers/config.helper';
import { BrowserAccess, browserAccessPort, startBrowserAccess } from '../../setup/browser-access';
import { promptHidden } from '../../setup/prompts';

export default class SetupAmazon extends Command {
  static description = 'Sign in manually on the original Amazon page and save the local browser session';
  static flags = {
    tld: Flags.string({ default: 'de', env: 'AMAZON_TLD' }),
    timeout: Flags.integer({ default: 600, description: 'Manual sign-in timeout in seconds (30–1800)' })
  };
  async run(): Promise<void> {
    const { flags } = await this.parse(SetupAmazon);
    const definition = amazonDefinition(flags.tld);
    const timeout = integerValue(flags.timeout, 600, 30, 1800) * 1000;
    const state = stateDirectory();
    const configured = setupSecret('AMAZON_USERNAME');
    const username = (configured || await promptHidden('Amazon login e-mail (same account you will sign into): ')).trim();
    if (!username || /[\r\n\0]/.test(username)) this.error('Amazon login e-mail is required');
    checkAccount(state, flags.tld, username);
    const inDocker = process.env.DOCUDIGGER_DOCKER === 'true';
    let access: BrowserAccess | undefined;
    let browser: Browser | undefined;
    const previousDisplay = process.env.DISPLAY;
    try {
      if (inDocker) {
        access = await startBrowserAccess();
        process.env.DISPLAY = access.display;
      }
      browser = await new Puppeteer(false, [ '--window-size=1280,800', '--disable-dev-shm-usage',
        ...(inDocker ? ['--no-sandbox', '--disable-setuid-sandbox'] : []) ], inDocker).setup(true);
      const page = (await browser.pages())[0] || await browser.newPage();
      if (access) {
        this.log(`Open on this computer only: http://127.0.0.1:${browserAccessPort}/vnc.html?autoconnect=1&resize=scale`);
        this.log(`One-time browser access password: ${access.password}`);
      }
      this.log('Sign into Amazon yourself, including any verification. Do not select browser password saving.');
      this.log(`If redirected to the storefront, open ${definition.orderPage} inside the setup browser.`);
      await page.goto(definition.orderPage, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => undefined);
      await waitForInteractiveOrderHistory(page, definition, timeout);
      // Exit Chromium cleanly before recording a verified setup. The very same
      // profile is reused by future container runs, not exported to another OS.
      await browser.close();
      browser = undefined;
      bindAccount(state, flags.tld, username);
      if (!process.env.AMAZON_USERNAME && !process.env.AMAZON_USERNAME_FILE) storeSetupSecret('amazon-username', username);
      this.log('Amazon order history verified. Browser profile saved locally. No invoices or mail sent during setup.');
    } finally {
      try { if (browser) await browser.close(); }
      finally {
        if (previousDisplay === undefined) delete process.env.DISPLAY;
        else process.env.DISPLAY = previousDisplay;
        if (access) await access.close();
      }
    }
  }
}
