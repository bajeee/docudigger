import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

/** Do not accept secrets in command-line arguments, logs, or piped input. */
export async function promptHidden(message: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run this setup command in an interactive terminal');
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    process.stdout.write(message);
    return await new Promise<string>((resolve, reject) => {
      reader.once('SIGINT', () => reject(new Error('Setup cancelled')));
      reader.once('close', () => reject(new Error('Setup input closed')));
      reader.question('', resolve);
    });
  } finally {
    reader.close();
    process.stdout.write('\n');
  }
}
