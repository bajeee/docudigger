import { Command } from '@oclif/core';
import { storeSetupSecret } from '../../helpers/config.helper';
import { promptHidden } from '../../setup/prompts';

export default class SmtpPassword extends Command {
  static description = 'Set the SMTP password in the private data volume using hidden input';
  async run(): Promise<void> {
    if (process.env.SMTP_PASSWORD || process.env.SMTP_PASSWORD_FILE) {
      this.error('Remove SMTP_PASSWORD and SMTP_PASSWORD_FILE from the environment before using the local setup command');
    }
    const first = await promptHidden('SMTP password: ');
    const second = await promptHidden('Repeat SMTP password: ');
    if (first !== second) this.error('Passwords do not match; nothing saved');
    storeSetupSecret('smtp-password', first);
    this.log('SMTP password saved in the private data volume. No email was sent.');
  }
}
