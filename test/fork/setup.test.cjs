const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const puppeteer = require('puppeteer');
const { setupSecret, storeSetupSecret, setupFile } = require('../../dist/helpers/config.helper');
const { amazonDefinition, checkAccount, bindAccount, waitForInteractiveOrderHistory } = require('../../dist/setup/amazon-session');
const { startBrowserAccess } = require('../../dist/setup/browser-access');
const { login } = require('../../dist/commands/scrape/amazon/helpers/auth.helper');
const { amazonSelectors } = require('../../dist/commands/scrape/amazon/helpers/selectors.helper');
const { mailConfig } = require('../../dist/mail/dispatcher');
const chrome = process.env.TEST_CHROMIUM_PATH;
const args = ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage'];
const quiet = {info(){}};
function tmp(t) { const root=fs.mkdtempSync(path.join(os.tmpdir(),'docudigger-setup-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true})); return root; }
function env(t, changes) { const prior={}; for(const [k,v] of Object.entries(changes)) { prior[k]=process.env[k]; if(v===undefined)delete process.env[k]; else process.env[k]=v; } t.after(()=>{ for(const [k,v] of Object.entries(prior)) { if(v===undefined)delete process.env[k];else process.env[k]=v; } }); }

test('setup values persist with restrictive permissions; explicit env overrides local files', t=>{
  const root=tmp(t);env(t,{DOCUDIGGER_STATE_DIR:root,SMTP_PASSWORD:'',SMTP_PASSWORD_FILE:undefined,AMAZON_USERNAME:'',AMAZON_USERNAME_FILE:undefined,SMTP_ENABLED:'true',SMTP_HOST:'localhost',SMTP_FROM:'sender@example.test',SMTP_TO:'receiver@example.test',SMTP_USER:'sender@example.test',SMTP_USER_FILE:undefined});
  assert.equal(setupSecret('SMTP_PASSWORD'),undefined);
  storeSetupSecret('smtp-password','fixture password #1');
  storeSetupSecret('amazon-username','account@example.test');
  assert.equal(setupSecret('SMTP_PASSWORD'),'fixture password #1');
  assert.equal(mailConfig().password,'fixture password #1');
  assert.equal(setupSecret('AMAZON_USERNAME'),'account@example.test');
  assert.equal(fs.statSync(setupFile('smtp-password')).mode&0o777,0o600);
  assert.equal(fs.statSync(path.dirname(setupFile('smtp-password'))).mode&0o777,0o700);
  process.env.SMTP_PASSWORD='explicit-fixture';assert.equal(setupSecret('SMTP_PASSWORD'),'explicit-fixture');
  assert.throws(()=>storeSetupSecret('smtp-password','\n'));
  assert.equal(fs.readFileSync(setupFile('smtp-password'),'utf8'),'fixture password #1');
  checkAccount(root,'de','account@example.test');bindAccount(root,'de','account@example.test');
  assert.doesNotThrow(()=>checkAccount(root,'de','ACCOUNT@example.test'));
  assert.throws(()=>checkAccount(root,'de','another@example.test'),/account changed/);
  assert.throws(()=>amazonDefinition('de.evil.test'));
});

const hasPty=spawnSync('script',['--version'],{stdio:'ignore'}).status===0;
test('CLI SMTP password input is hidden, confirmed and persists; mismatch keeps old secret', {skip:!hasPty,timeout:20000},async t=>{
  const root=tmp(t), sample='fixture-only-SMTP-8@#XY';
  const run=(a,b)=>new Promise((resolve,reject)=>{
    const child=spawn('script',['-qefc','node bin/run setup smtp-password','/dev/null'],{env:{...process.env,DOCUDIGGER_STATE_DIR:root,SMTP_PASSWORD:'',SMTP_PASSWORD_FILE:''},stdio:['pipe','pipe','pipe']});
    let output='',stage=0;
    child.stdout.on('data',data=>{output+=data.toString(); if(stage===0&&output.includes('SMTP password: ')){stage=1;child.stdin.write(a+'\n');} if(stage===1&&output.includes('Repeat SMTP password: ')){stage=2;child.stdin.write(b+'\n');child.stdin.end();}});
    child.stderr.on('data',data=>output+=data.toString());child.on('error',reject);child.once('exit',code=>resolve({code,output}));
    t.after(()=>{if(child.exitCode===null)child.kill();});
  });
  const first=await run(sample,sample);assert.equal(first.code,0,first.output);assert.ok(!first.output.includes(sample));
  const file=path.join(root,'secrets','smtp-password');assert.equal(fs.readFileSync(file,'utf8'),sample);
  const second=await run('other-fixture','mismatch-fixture');assert.notEqual(second.code,0);assert.ok(!second.output.includes('other-fixture'));assert.match(second.output,/Passwords do not match/);assert.equal(fs.readFileSync(file,'utf8'),sample);
});

async function interceptLogin(page) {
  await page.setRequestInterception(true);
  page.on('request',req=>{
    const url=new URL(req.url()); if(url.hostname!=='www.amazon.de')return req.abort();
    if(url.pathname==='/ap/signin')return req.respond({status:200,contentType:'text/html',body:'<a id="manual" href="/ap/manual-complete">Simulated manual sign-in</a>'});
    if(url.pathname==='/ap/manual-complete')return req.respond({status:302,headers:{location:'/your-orders/orders','set-cookie':'setup_fixture=verified; Max-Age=86400; Path=/; Secure; HttpOnly; SameSite=Lax'}});
    if(url.pathname==='/your-orders/orders'){
      if(!(req.headers().cookie||'').includes('setup_fixture=verified'))return req.respond({status:302,headers:{location:'/ap/signin'}});
      return req.respond({status:200,contentType:'text/html',body:'<select name="timeFilter"><option value="year-2026">2026</option></select>'});
    }
    return req.abort();
  });
}

test('interactive Amazon order page verification, without automatic credential submission', {skip:!chrome,timeout:20000},async t=>{
  const definition=amazonDefinition('de');
  const browser=await puppeteer.launch({headless:true,executablePath:chrome,args});t.after(()=>browser.close());
  const page=await browser.newPage();await interceptLogin(page);
  await page.goto(definition.orderPage);assert.match(page.url(),/\/ap\/signin/);
  await assert.rejects(waitForInteractiveOrderHistory(page,definition,600),/timed out/);
  const wait=waitForInteractiveOrderHistory(page,definition,10000);
  await page.click('#manual');await wait;
  assert.equal(await login(page,amazonSelectors,{username:'account@example.test',password:''},definition,quiet),true);
});

test('full Chromium restarts with the saved profile, no Amazon password', {skip:!chrome||process.env.TEST_PROFILE_RESTART!=='true',timeout:40000},async t=>{
  const profile=tmp(t), definition=amazonDefinition('de');
  let browser; t.after(async()=>{if(browser)await browser.close();});
  const launch=()=>puppeteer.launch({headless:true,executablePath:chrome,args,userDataDir:profile});
  browser=await launch();let page=await browser.newPage();await interceptLogin(page);
  await page.goto(definition.orderPage);assert.match(page.url(),/\/ap\/signin/);
  await assert.rejects(waitForInteractiveOrderHistory(page,definition,600),/timed out/);
  const wait=waitForInteractiveOrderHistory(page,definition,10000);
  await page.click('#manual');await wait;
  await browser.close();browser=undefined;
  browser=await launch();page=await browser.newPage();await interceptLogin(page);
  assert.equal(await login(page,amazonSelectors,{username:'account@example.test',password:''},definition,quiet),true);
  await browser.close();browser=undefined;
});

test('setup container starts password-protected browser viewer and a real interactive Chromium', {skip:process.env.TEST_DOCKER_LOGIN_UI!=='true'||!chrome,timeout:40000},async t=>{
  const profile=tmp(t);const access=await startBrowserAccess();t.after(()=>access.close());
  assert.equal(access.password.length,8);
  const response=await fetch('http://127.0.0.1:6080/vnc.html');assert.equal(response.status,200);assert.match(await response.text(),/noVNC/i);
  // Verify a WebSocket forwards VNC's authentication handshake, not a public desktop.
  await new Promise((resolve,reject)=>{
    const ws=new WebSocket('ws://127.0.0.1:6080/websockify',['binary']);ws.binaryType='arraybuffer';let stage=0;
    const timer=setTimeout(()=>{ws.close();reject(Error('VNC handshake timed out'));},5000);
    let buffered=Buffer.alloc(0);
    ws.onmessage=e=>{try { buffered=Buffer.concat([buffered,Buffer.from(e.data)]);if(stage===0){if(buffered.length<12)return;assert.match(buffered.subarray(0,12).toString(),/^RFB /);buffered=buffered.subarray(12);stage=1;ws.send(Buffer.from('RFB 003.008\n'));}else{if(buffered.length<1+buffered[0])return;const types=buffered.subarray(1,1+buffered[0]);clearTimeout(timer);ws.close();assert.ok(types.includes(2),'VNC password authentication required');assert.ok(!types.includes(1),'Unauthenticated VNC must not be offered');resolve();}}catch(e){clearTimeout(timer);ws.close();reject(e);}};
    ws.onerror=()=>{clearTimeout(timer);reject(Error('VNC WebSocket failed'));};
  });
  const browser=await puppeteer.launch({headless:false,executablePath:chrome,args,userDataDir:profile,env:{...process.env,DISPLAY:access.display}});t.after(()=>browser.close());
  const page=await browser.newPage();await interceptLogin(page);const definition=amazonDefinition('de');
  await page.goto(definition.orderPage);const wait=waitForInteractiveOrderHistory(page,definition,10000);await page.click('#manual');await wait;
  await browser.close();await access.close();
  const reopened=await puppeteer.launch({headless:true,executablePath:chrome,args,userDataDir:profile});t.after(()=>reopened.close());
  const next=await reopened.newPage();await interceptLogin(next);
  assert.equal(await login(next,amazonSelectors,{username:'account@example.test',password:''},definition,quiet),true);
});
