const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DateTime } = require('luxon');
const { booleanValue, integerValue } = require('../../dist/helpers/config.helper');
const { getOrderId, parseOrderDate, yearPageUrl, scanningYears, invoiceLinks } = require('../../dist/commands/scrape/amazon/helpers/order.helper');
const { validPdf, FileHandler } = require('../../dist/commands/scrape/amazon/helpers/file.helper');
const { waitForManualOtp } = require('../../dist/commands/scrape/amazon/helpers/auth.helper');
const { MailDispatcher } = require('../../dist/mail/dispatcher');
const { InvoiceStatus } = require('../../dist/enums/invoice-status.enum');
const log = { info(){}, warn(){}, error(){}, debug(){} };
function tmp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docudigger-test-')); t.after(() => fs.rmSync(dir,{recursive:true,force:true})); return dir; }
function pdf(label) { return Buffer.from('%PDF-1.4\n% synthetic test ' + label + '\n%%EOF\n'); }
function filename(id, suffix='a') { return '2026-12-01_AMZ_302-1234567-' + String(id).padStart(7,'0') + '_' + suffix + '.pdf'; }
function config(overrides={}) { return { host:'localhost', port:465, secure:true, from:'sender@example.test', to:'receiver@example.test', sendExisting:false, maxPerRun:50, ...overrides }; }

test('environment values respect literal false, validate ranges', () => {
  assert.equal(booleanValue('false', true),false); assert.equal(booleanValue('true'),true);
  assert.throws(()=>booleanValue('maybe')); assert.throws(()=>integerValue(0,20,1,100));
});
test('German dates, English dates and order IDs', () => {
  assert.equal(parseOrderDate('21. Dezember 2026'),'2026-12-21');
  assert.equal(parseOrderDate('December 21, 2026','en-US'),'2026-12-21');
  assert.equal(parseOrderDate('Marco Franke'), undefined);
  assert.equal(getOrderId('/invoice/popover?orderId=302-1234567-1234567'),'302-1234567-1234567');
});
test('first page starts at index zero; legacy and new filter', () => {
  const page = 'https://www.amazon.de/your-orders/orders';
  assert.equal(new URL(yearPageUrl(page,2026,0)).searchParams.get('startIndex'),'0');
  assert.equal(new URL(yearPageUrl(page,2026,2)).searchParams.get('startIndex'),'20');
  assert.equal(new URL(yearPageUrl(page,2026,0,'orderFilter')).searchParams.get('orderFilter'),'year-2026');
});
test('rolling window includes previous year at New Year; explicit backfill wins', () => {
  const now=DateTime.fromISO('2026-01-03T12:00:00');
  assert.deepEqual(scanningYears([2024,2026,2025,2025],now,true,90),[2026,2025]);
  assert.deepEqual(scanningYears([2024,2026,2025],now,false,90),[2026,2025,2024]);
  assert.deepEqual(scanningYears([2026,2025],now,true,90,2024),[2024]);
});
test('only invoice documents on configured Amazon domain; no order summaries', () => {
  const links=[
    {href:'https://www.amazon.de/documents/download/one',label:'Rechnung 1'},
    {href:'https://www.amazon.de/invoice.pdf?order=1',label:'Rechnung 2'},
    {href:'https://www.amazon.de/documents/download/one',label:'Rechnung 1'},
    {href:'https://www.amazon.de/documents/download/summary',label:'Bestellübersicht'},
    {href:'https://amazon.de.evil.test/documents/download/x',label:'Rechnung'},
    {href:'http://www.amazon.de/documents/download/x',label:'Rechnung'},
    {href:'https://www.amazon.de/order-summary',label:'Bestellübersicht'}
  ];
  assert.deepEqual(invoiceLinks(links,'de'),[links[0].href,links[1].href]);
});
test('PDF validation and content-addressed storage: identical PDFs dedup; changed PDF retained', t=>{
  const dir=tmp(t); const handler=new FileHandler(log,{fileDestinationFolder:dir, subFolderForPages:true},'amazon');
  const order={number:'302-1234567-1234567',date:'2026-12-21',datePlain:'',invoices:[]};
  const invoice=()=>({status:InvoiceStatus.determined,url:'https://www.amazon.de/invoice.pdf'});
  assert.equal(validPdf(Buffer.from('<html>%PDF- %%EOF</html>')),false);
  assert.equal(validPdf(Buffer.from('%PDF-1.4 truncated')),false);
  const a=invoice(),b=invoice(),c=invoice();
  let first=handler.save(a,order,pdf('a'));
  assert.equal(handler.save(b,order,pdf('a')),first);
  assert.equal(b.status,InvoiceStatus.skipped);
  assert.notEqual(handler.save(c,order,pdf('b')),first);
  assert.equal(fs.readdirSync(path.join(dir,'amazon')).length,2);
  assert.throws(()=>handler.save(invoice(),order,Buffer.from('<html>login</html>')));
});
test('first successful scrape baselines historical PDFs, then sends new: persistent restart dedup', async t=>{
  const dir=tmp(t), journal=path.join(dir,'state','mail.json'), sent=[];
  fs.writeFileSync(path.join(dir,filename(1)),pdf('old'));
  const dispatcher=()=>new MailDispatcher(config(),dir,journal,log,async doc=>sent.push(doc.name));
  assert.deepEqual(await dispatcher().flush(false),{sent:0,failed:0,baselined:0});
  assert.equal(fs.existsSync(journal),false);
  assert.equal((await dispatcher().flush(true)).baselined,1);
  fs.writeFileSync(path.join(dir,filename(2)),pdf('new'));
  fs.writeFileSync(path.join(dir,filename(3)),Buffer.from('<html>Login</html>'));
  fs.writeFileSync(path.join(dir,filename(4)),pdf('new'));
  assert.equal((await dispatcher().flush(true)).sent,1);
  assert.equal((await dispatcher().flush(true)).sent,0);
  assert.equal(sent.length,1);
  assert.equal(JSON.parse(fs.readFileSync(journal)).version,1);
});
test('failed SMTP remains pending across restart, succeeds once and is not resent',async t=>{
  const dir=tmp(t), journal=path.join(dir,'mail.json'); let attempts=0;
  fs.writeFileSync(path.join(dir,filename(1)),pdf('pending'));
  const make=()=>new MailDispatcher(config({sendExisting:true}),dir,journal,log,async()=>{ if(++attempts===1)throw Error('SMTP failed');});
  assert.equal((await make().flush(false)).failed,1);
  assert.equal((await make().flush(false)).sent,1);
  assert.equal((await make().flush(true)).sent,0);
  assert.equal(attempts,2);
});
test('mail queue limit, corrupted journal and recipient change fail safely',async t=>{
  const dir=tmp(t),journal=path.join(dir,'mail.json'), sent=[];
  fs.writeFileSync(path.join(dir,filename(1)),pdf('a'));
  fs.writeFileSync(path.join(dir,filename(2)),pdf('b'));
  const make=(overrides)=>new MailDispatcher(config({sendExisting:true,maxPerRun:1,...overrides}),dir,journal,log,async doc=>sent.push(doc.hash));
  assert.equal((await make().flush(true)).sent,1);
  assert.equal((await make().flush(true)).sent,1);
  await assert.rejects(make({to:'someoneelse@example.test'}).flush(true),/SMTP_TO changed/);
  fs.writeFileSync(journal,'{bad json');
  await assert.rejects(make().flush(true));
  assert.equal(sent.length,2);
});
test('OTP file consumed once; old code discarded; no automatic challenge solution',async t=>{
  const dir=tmp(t),file=path.join(dir,'otp');
  fs.writeFileSync(file,'999999');
  const promise=waitForManualOtp(file,2500,log);
  setTimeout(()=>fs.writeFileSync(file,'123456'),250);
  assert.equal(await promise,'123456');assert.equal(fs.existsSync(file),false);
  await assert.rejects(waitForManualOtp(file,110,log),/timed out/);
});
