const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');
const Amazon = require('../../dist/commands/scrape/amazon').default;
const { FileHandler } = require('../../dist/commands/scrape/amazon/helpers/file.helper');
const { login } = require('../../dist/commands/scrape/amazon/helpers/auth.helper');
const { amazonSelectors } = require('../../dist/commands/scrape/amazon/helpers/selectors.helper');
const chrome=process.env.TEST_CHROMIUM_PATH;
const year = new Date().getFullYear();
const quiet={info(){},warn(){},error(){},debug(){}};
const orderId=n=>'302-1234567-'+String(n).padStart(7,'0');
const card=(n,links,hasTrigger=true)=>`<div class="order-card js-order-card">
  <div class="order-header"><span class="a-size-base a-color-secondary aok-break-word">01. Dezember ${year}</span></div>
  <div class="yohtmlc-order-id"><span>Bestellnummer</span><span>${orderId(n)}</span></div>
  ${hasTrigger?`<a href="/invoice/popover?orderId=${orderId(n)}" onclick="event.preventDefault();openPop(${n})">Rechnung</a>
  <div class="a-popover" id="pop${n}" aria-hidden="true" style="display:none"><div class="a-popover-content">
  ${links.length?`<ul class="invoice-list">${links.map(([href,label])=>`<li><a href="/documents/download/${href}">${label}</a></li>`).join('')}</ul>`:'Rechnung anfordern'}
  </div></div>`:'Storniert'}</div>`;
const menu=`<select id="time-filter" name="timeFilter"><option value="year-${year}">${year}</option><option value="year-${year-1}">${year-1}</option></select>`;
function html(index,delayed,invalid){
 const orders=index===0?card(1,[],false)+card(2,[['a','Rechnung 1'],['b','Rechnung 2'],['summary','Bestellübersicht']])+card(3,delayed?[['delayed','Rechnung']]:[]):card(4,[['c','Rechnung']])+(invalid?card(5,[['invalid','Rechnung']]):'');
 return `<!doctype html><html lang="de-DE"><body>${menu}${orders}<ul class="a-pagination"><li class="a-last ${index?'a-disabled':''}">${index?'Weiter':'<a href="?startIndex=10">Weiter</a>'}</li></ul>
 <script>function openPop(n){let el=document.getElementById('pop'+n);el.style.display='block';el.setAttribute('aria-hidden','false')} document.addEventListener('keydown',e=>{if(e.key==='Escape') for(let el of document.querySelectorAll('.a-popover')){el.style.display='none';el.setAttribute('aria-hidden','true')}})</script></body></html>`;
}

test('intercepted Amazon browser workflow: first and second pages, canceled order, multiple PDFs, delayed invoice next run, dedup and bad PDF rejection', {skip:!chrome,timeout:90000}, async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'docudigger-browser-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const browser=await puppeteer.launch({headless:true,executablePath:chrome,args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage']}); t.after(()=>browser.close());
 const originalState=process.env.DOCUDIGGER_STATE_DIR, originalMail=process.env.SMTP_ENABLED;
 process.env.DOCUDIGGER_STATE_DIR=path.join(root,'state');process.env.SMTP_ENABLED='false';
 t.after(()=>{if(originalState===undefined)delete process.env.DOCUDIGGER_STATE_DIR;else process.env.DOCUDIGGER_STATE_DIR=originalState;if(originalMail===undefined)delete process.env.SMTP_ENABLED;else process.env.SMTP_ENABLED=originalMail;});
 const pages=[], docs=[]; let delayed=false, invalid=false;
 async function makePage(){
   const page=await browser.newPage(); await page.setRequestInterception(true);
   page.on('request',req=>{
     const url=new URL(req.url());
     if(url.hostname!=='www.amazon.de')return req.abort();
     if(url.pathname==='/your-orders/orders'){
       const index=Number(url.searchParams.get('startIndex')||0);pages.push(index);
       return req.respond({status:200,contentType:'text/html',body:html(index,delayed,invalid)});
     }
     if(url.pathname.startsWith('/documents/download/')){
       const id=url.pathname.split('/').pop();docs.push(id);
       return req.respond({status:200,contentType:id==='invalid'?'text/html':'application/pdf',body:id==='invalid'?'<html>Login</html>':'%PDF-1.4\n% '+id+'\n%%EOF\n'});
     }
     return req.abort();
   });
   return page;
 }
 async function run(){
   const cmd=new Amazon([],{bin:'docudigger'});
   cmd.logger=quiet; cmd.flags={username:'test@example.test',tld:'de',onlyNew:true,lookbackDays:90,yearFilter:year,maxPages:10,fileDestinationFolder:path.join(root,'invoices'),subFolderForPages:true};
   cmd.selectorWaitTimeout=3000;
   cmd.processJsonFile=path.join(root,'state','process.json');
   cmd.fileHandler=new FileHandler(quiet,cmd.flags,'amazon');
   let page;cmd.newPage=async()=>page=await makePage();cmd.closeBrowser=async()=>page?.close();
   await cmd.run();
 }
 await run();
 assert.ok(pages.includes(0)&&pages.includes(10));assert.deepEqual(docs.sort(),['a','b','c']);docs.length=0;
 const invoiceDir=path.join(root,'invoices','amazon');
 assert.equal(fs.readdirSync(invoiceDir).length,3);
 delayed=true;await run();assert.deepEqual(docs,['delayed']);assert.equal(fs.readdirSync(invoiceDir).length,4);
 docs.length=0; invalid=true; await assert.rejects(run(),/failed/);assert.deepEqual(docs,['invalid']);
 assert.equal(fs.readdirSync(invoiceDir).length,4);
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'state','process.json'))).amazon.succeeded,false);
});

test('intercepted username/password sign-in with persisted order page check', {skip:!chrome,timeout:30000}, async t=>{
 const browser=await puppeteer.launch({headless:true,executablePath:chrome,args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage']});t.after(()=>browser.close());
 const page=await browser.newPage();await page.setRequestInterception(true);
 let loggedIn=false;
 page.on('request',req=>{
  const u=new URL(req.url()); if(u.hostname!=='www.amazon.de')return req.abort();
  let body;
  if(u.pathname==='/your-orders/orders' && !loggedIn)body='<form action="/ap/password"><input name="email" type="email" id="ap_email"><button type="submit">Continue</button></form>';
  else if(u.pathname==='/ap/password')body='<form action="/ap/verified"><input name="password" type="password" id="ap_password"><button type="submit">Sign in</button></form>';
  else if(u.pathname==='/ap/verified'){loggedIn=true;return req.respond({status:302,headers:{location:'https://www.amazon.de/'}});}
  else if(u.pathname==='/')body='<html><body>Signed in</body></html>';
  else if(loggedIn)body=menu;
  else return req.abort();
  return req.respond({status:200,contentType:'text/html',body});
 });
 // Use a fake password; all requests are intercepted locally.
 assert.equal(await login(page,amazonSelectors,{username:'test@example.test',password:'fake-password'},{tld:'de',orderPage:'https://www.amazon.de/your-orders/orders',loginPage:'https://www.amazon.de/ap/signin'},quiet),true);
 assert.equal(loggedIn,true);
});
