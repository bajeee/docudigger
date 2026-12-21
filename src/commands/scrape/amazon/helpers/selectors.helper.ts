import { AmazonSelectors } from "../../../../interfaces/selectors.interface";

export const amazonSelectors: AmazonSelectors = {
  orderCards: '.order-card.js-order-card, div.order.js-order-card',
  invoiceSpans: 'a[href*="/invoice/popover"], span.hide-if-no-js .a-declarative[data-action="a-popover"]',
  orderNr: '.yohtmlc-order-id span:nth-last-child(1) bdi, .yohtmlc-order-id span:nth-last-child(1)',
  orderDate: '.order-header .a-size-base.a-color-secondary.aok-break-word, .a-column .a-row:nth-last-child(1) span',
  popover: '.a-popover[aria-hidden="false"], .a-popover:not([aria-hidden="true"])',
  invoiceList: 'ul.invoice-list, .a-popover-content',
  invoiceLinks: 'a[href*="invoice.pdf"], a[href*="/documents/download/"]',
  pagination: 'ul.a-pagination',
  yearFilter: '#time-filter, select[name="timeFilter"], #orderFilter, select[name="orderFilter"]',
  authError: '#auth-error-message-box, #auth-error-message-box .a-unordered-list li',
  authWarning: '#auth-warning-message-box, #auth-warning-message-box .a-unordered-list li',
  captchaPage: 'form.cvf-widget-form-captcha, #captchacharacters, #auth-captcha-image, form[action*="validateCaptcha"]'
};
