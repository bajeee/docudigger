import { DateTime } from 'luxon';

const ORDER_ID = /[A-Za-z0-9]{3}-\d{7}-\d{7}/;
export function getOrderId(value: string): string | undefined { return value.match(ORDER_ID)?.[0]; }

export function parseOrderDate(value: string, locale = 'de-DE'): string | undefined {
  const text = value.replace(/\s+/g, ' ').trim();
  for (const language of [...new Set([locale, 'de-DE', 'en-US', 'en-GB'])]) {
    for (const format of ['DDD', 'd. MMMM yyyy', 'd MMMM yyyy', 'MMMM d, yyyy', 'd.M.yyyy', 'yyyy-MM-dd']) {
      const dt = DateTime.fromFormat(text, format, { locale: language });
      if (dt.isValid) return dt.toISODate() ?? undefined;
    }
  }
  return undefined;
}

export function yearPageUrl(orderPage: string, year: number, pageIndex: number, filterName = 'timeFilter'): string {
  const url = new URL(orderPage);
  url.searchParams.set(filterName === 'orderFilter' ? 'orderFilter' : 'timeFilter', `year-${year}`);
  url.searchParams.set('startIndex', String(pageIndex * 10));
  return url.href;
}

export function scanningYears(available: number[], now: DateTime, onlyNew: boolean, lookbackDays: number, fixedYear?: number): number[] {
  if (fixedYear) return [fixedYear];
  const unique = [...new Set(available)].filter(Number.isInteger).sort((a,b) => b-a);
  if (!onlyNew) return unique;
  const oldest = now.minus({ days: lookbackDays }).year;
  return unique.filter(year => year >= oldest && year <= now.year);
}

export function isAllowedAmazonUrl(raw: string, tld: string): boolean {
  try {
    const url = new URL(raw);
    const domain = `amazon.${tld}`;
    return url.protocol === 'https:' && !url.username && !url.password && (url.hostname === domain || url.hostname.endsWith('.' + domain));
  } catch { return false; }
}

export function invoiceLinks(links: Array<{ href: string; label: string }>, tld: string): string[] {
  const grouped = new Map<string, string[]>();
  for (const { href, label } of links) {
    if (!isAllowedAmazonUrl(href, tld)) continue;
    if (!grouped.has(href)) grouped.set(href, []);
    grouped.get(href)!.push(label);
  }
  const rejected = /bestellübersicht|bestellbestätigung|bestelldetails|order summary|order confirmation|order details|lieferschein|delivery note|return label/i;
  const accepted = /rechnung|invoice|gutschrift|credit note|facture|fattura|factura|factuur|faktura|avoir|nota de crédito/i;
  return Array.from(grouped).filter(([href, labels]) => {
    const url = new URL(href);
    if (labels.some(label => rejected.test(label))) return false;
    if (/invoice\.pdf$/i.test(url.pathname)) return true;
    // The generic documents endpoint can also serve order summaries. Require
    // an invoice/credit-note label; never assume every PDF there is an invoice.
    return /\/documents\/download\//i.test(url.pathname) && labels.some(label => accepted.test(label));
  }).map(([href]) => href);
}
