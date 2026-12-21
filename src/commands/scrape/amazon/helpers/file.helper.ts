import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, sha256 } from '../../../../helpers/config.helper';
import { InvoiceStatus } from '../../../../enums/invoice-status.enum';
import { Invoice } from '../../../../interfaces/invoice.interface';
import { Scrape } from '../../../../interfaces/scrape.interface';
import { Logger } from 'winston';
import { Page } from 'puppeteer';
import { isAllowedAmazonUrl } from './order.helper';

export const MAX_PDF_BYTES = 25 * 1024 * 1024;
export function validPdf(buffer: Buffer): boolean {
  return buffer.length > 10 && buffer.length <= MAX_PDF_BYTES
    && buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))
    && buffer.subarray(Math.max(0, buffer.length - 4096)).includes(Buffer.from('%%EOF'));
}

export async function fetchPdf(page: Page, url: string, tld: string, timeout: number): Promise<Buffer> {
  if (!isAllowedAmazonUrl(url, tld)) throw new Error('Invoice link outside configured Amazon domain');
  const data = await page.evaluate(async (url, timeout, maxBytes) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, { credentials: 'include', signal: controller.signal, redirect: 'follow' });
      if (!response.ok) throw new Error(`Invoice download HTTP ${response.status}`);
      const length = Number(response.headers.get('content-length'));
      if (length > maxBytes) throw new Error('Invoice exceeds maximum size');
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Empty invoice response');
      let total = 0;
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) { await reader.cancel(); throw new Error('Invoice exceeds maximum size'); }
        chunks.push(value);
      }
      const blob = new Blob(chunks);
      return await new Promise<string>((resolve, reject) => {
        const fileReader = new FileReader();
        fileReader.onload = () => resolve(String(fileReader.result).split(',')[1] ?? '');
        fileReader.onerror = () => reject(new Error('Cannot read invoice'));
        fileReader.readAsDataURL(blob);
      });
    } finally { clearTimeout(timer); }
  }, url, timeout, MAX_PDF_BYTES);
  const buffer = Buffer.from(data, 'base64');
  if (!validPdf(buffer)) throw new Error('Download is not a complete PDF');
  return buffer;
}

export class FileHandler<T = unknown> {
  constructor(private logger: Logger, private flags: { fileDestinationFolder: string; subFolderForPages?: boolean }, private pluginName: string) {}
  save(invoice: Invoice, order: Scrape, buffer: Buffer): string {
    if (!validPdf(buffer)) throw new Error('Refusing to store invalid PDF');
    if (!/^[A-Za-z0-9]{3}-\d{7}-\d{7}$/.test(order.number)) throw new Error('Invalid order number');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(order.date ?? '') ? order.date : 'unknown-date';
    const folder = path.resolve(this.flags.fileDestinationFolder, this.flags.subFolderForPages ? this.pluginName : '');
    const file = path.join(folder, `${date}_AMZ_${order.number}_${sha256(buffer)}.pdf`);
    if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === sha256(buffer)) {
      invoice.status = InvoiceStatus.skipped;
    } else {
      atomicWrite(file, buffer);
      invoice.status = InvoiceStatus.saved;
      this.logger.info(`Saved invoice for order ${order.number}`);
    }
    invoice.path = file;
    return file;
  }
}
