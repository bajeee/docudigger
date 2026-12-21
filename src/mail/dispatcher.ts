import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { atomicWrite, booleanValue, integerValue, secret, setupSecret, sha256 } from '../helpers/config.helper';
import { MAX_PDF_BYTES, validPdf } from '../commands/scrape/amazon/helpers/file.helper';

export interface MailConfig {
  host: string; port: number; secure: boolean; user?: string; password?: string;
  from: string; to: string; sendExisting: boolean; maxPerRun: number;
}
type Document = { file: string; name: string; hash: string; buffer: Buffer };
type Journal = { version: 1; recipient: string; sent: Record<string, string>; baseline: Record<string, string> };
type Log = { info(message: string): unknown; warn(message: string): unknown; error(message: string): unknown };
export type Sender = (document: Document) => Promise<void>;

export function mailConfig(): MailConfig | undefined {
  if (!booleanValue(process.env.SMTP_ENABLED)) return undefined;
  const host = process.env.SMTP_HOST?.trim();
  const from = process.env.SMTP_FROM?.trim();
  const to = process.env.SMTP_TO?.trim();
  const address = /^[^\s<>,@]+@[^\s<>,@]+\.[^\s<>,@]+$/;
  if (!host || !from || !to || !address.test(from) || !address.test(to)) {
    throw new Error('SMTP_ENABLED=true requires SMTP_HOST, SMTP_FROM and one SMTP_TO address');
  }
  const port = integerValue(process.env.SMTP_PORT, 587, 1, 65535);
  const secure = booleanValue(process.env.SMTP_SECURE, port === 465);
  const user = secret('SMTP_USER');
  const password = setupSecret('SMTP_PASSWORD');
  if (!!user !== !!password) throw new Error('SMTP_USER and SMTP_PASSWORD must be configured together');
  return { host, from, to, port, secure, user, password,
    sendExisting: booleanValue(process.env.SMTP_SEND_EXISTING),
    maxPerRun: integerValue(process.env.SMTP_MAX_PER_RUN, 50, 1, 1000) };
}

export function smtpSender(config: MailConfig): Sender {
  const transport = nodemailer.createTransport({
    host: config.host, port: config.port, secure: config.secure,
    requireTLS: !config.secure, // STARTTLS mandatory on non-implicit-TLS ports.
    tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    auth: config.user ? { user: config.user, pass: config.password! } : undefined,
    connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000,
    logger: false, debug: false
  });
  return async document => {
    const result = await transport.sendMail({
      from: config.from, to: config.to,
      subject: 'Amazon-Rechnung: ' + document.name.replace(/\.pdf$/i, ''),
      text: 'Im Anhang findest du eine von deinem Amazon-Konto heruntergeladene Rechnung.',
      messageId: '<' + document.hash + '@docudigger.local>',
      attachments: [{ filename: document.name, content: document.buffer, contentType: 'application/pdf' }]
    });
    if (!result.accepted?.length || result.rejected?.length) throw new Error('SMTP recipient not accepted');
  };
}

function* invoiceFiles(root: string): Iterable<string> {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) yield* invoiceFiles(file);
    else if (entry.isFile() && /_AMZ_[A-Za-z0-9]{3}-\d{7}-\d{7}_.+\.pdf$/i.test(entry.name)) yield file;
  }
}

export function readDocument(file: string): Document | undefined {
  if (fs.statSync(file).size > MAX_PDF_BYTES) return undefined;
  const buffer = fs.readFileSync(file);
  if (!validPdf(buffer)) return undefined;
  return { file, name: path.basename(file), hash: sha256(buffer), buffer };
}

/** One runner per data directory. Journal records only successful SMTP acceptance. */
export class MailDispatcher {
  private journal: Journal | undefined;
  private readonly send: Sender;
  private readonly recipient: string;
  constructor(private readonly config: MailConfig, private readonly root: string, private readonly journalPath: string,
    private readonly log: Log, sender?: Sender) {
    this.send = sender ?? smtpSender(config);
    this.recipient = sha256(config.to.toLowerCase());
  }
  private readJournal(): Journal | undefined {
    if (!fs.existsSync(this.journalPath)) return undefined;
    const value = JSON.parse(fs.readFileSync(this.journalPath, 'utf8')) as Journal;
    if (value.version !== 1 || typeof value.recipient !== 'string' || !value.sent || !value.baseline
        || typeof value.sent !== "object" || typeof value.baseline !== "object"
        || Array.isArray(value.sent) || Array.isArray(value.baseline)) throw new Error('Invalid mail journal; refusing to resend history');
    if (value.recipient !== this.recipient) throw new Error('SMTP_TO changed; archive mail journal intentionally before switching recipient');
    return value;
  }
  private save(): void { atomicWrite(this.journalPath, JSON.stringify(this.journal, null, 2)); }

  async flush(scrapeSucceeded: boolean): Promise<{ sent: number; failed: number; baselined: number }> {
    this.journal = this.readJournal();
    let sent = 0, failed = 0, baselined = 0;
    if (!this.journal) {
      // Safe default: first fully successful crawl is a baseline rather than a mail flood.
      if (!scrapeSucceeded && !this.config.sendExisting) return { sent, failed, baselined };
      this.journal = { version: 1, recipient: this.recipient, sent: {}, baseline: {} };
      if (!this.config.sendExisting) {
        for (const file of invoiceFiles(this.root)) {
          const doc = readDocument(file);
          if (!doc) { this.log.warn('Ignoring invalid PDF during mail baseline'); continue; }
          this.journal.baseline[doc.hash] = new Date().toISOString();
          baselined++;
        }
        this.save();
        this.log.info(`Mail baseline initialized: ${baselined} existing documents, no mail sent`);
        return { sent, failed, baselined };
      }
      this.save();
    }
    for (const file of invoiceFiles(this.root)) {
      if (sent + failed >= this.config.maxPerRun) break;
      const doc = readDocument(file);
      if (!doc) { this.log.warn('Ignoring invalid invoice PDF'); continue; }
      if (this.journal.sent[doc.hash] || this.journal.baseline[doc.hash]) continue;
      try { await this.send(doc); } catch {
        this.log.error('SMTP delivery failed; invoice remains pending for next run');
        failed++;
        continue;
      }
      // Never mark an email before SMTP acceptance. If writing the journal fails,
      // abort rather than risk continuing to email many unrecorded documents.
      this.journal.sent[doc.hash] = new Date().toISOString();
      this.save();
      sent++;
      this.log.info('Invoice email accepted by SMTP server');
    }
    return { sent, failed, baselined };
  }
}
