import { BaseCommand } from '../../classes/base.class';
import cron from 'node-cron';

export default class All extends BaseCommand<typeof All> {
  public pluginName = 'all';
  static description = 'Scrape providers once or on a schedule';
  static flags = {};
  private running = false;
  public async run(): Promise<void> {
    const recurring = this.flags.recurring;
    if (recurring && !cron.validate(this.flags.recurringCron)) throw new Error('Invalid RECURRING_PATTERN');
    await this.runAll(recurring);
    if (recurring) {
      cron.schedule(this.flags.recurringCron, () => { void this.runAll(true); }, { timezone: process.env.TZ || 'Europe/Berlin' });
      this.logger.info('Recurring invoice checks scheduled');
    }
  }
  private async runAll(recurring: boolean): Promise<void> {
    if (this.running) { this.logger.warn('Previous scrape still running, skipping overlapping trigger'); return; }
    this.running = true;
    try { await this.config.runCommand('scrape:amazon', []); }
    catch (error) {
      this.logger.error('Invoice check failed; see last run status and logs');
      if (!recurring) throw error;
    } finally { this.running = false; }
  }
}
