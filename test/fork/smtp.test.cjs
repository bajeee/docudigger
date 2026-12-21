const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { execFileSync, spawn } = require('node:child_process');

test('real SMTP over TLS on loopback with PDF MIME attachment (no external email)',{timeout:20000},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'docudigger-smtp-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const key=path.join(dir,'key.pem'),cert=path.join(dir,'cert.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-sha256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
  let message='';
  const server=tls.createServer({key:fs.readFileSync(key),cert:fs.readFileSync(cert)},socket=>{
    let buf='', data=false;socket.setEncoding('utf8');socket.write('220 localhost ESMTP test\r\n');
    socket.on('error',()=>{});
    socket.on('data',chunk=>{
      buf+=chunk;
      for(let i;(i=buf.indexOf('\r\n'))!==-1;){
        const line=buf.slice(0,i);buf=buf.slice(i+2);
        if(data){
          if(line==='.') {data=false; socket.write('250 2.0.0 accepted\r\n');}
          else message+=line+'\r\n';
        }else if(/^EHLO|^HELO/i.test(line))socket.write('250-localhost\r\n250 SIZE 30000000\r\n');
        else if(/^MAIL FROM:|^RCPT TO:/i.test(line))socket.write('250 OK\r\n');
        else if(/^DATA$/i.test(line)){data=true;socket.write('354 End data with <CRLF>.<CRLF>\r\n');}
        else if(/^QUIT$/i.test(line)){socket.end('221 Bye\r\n');}
        else socket.write('250 OK\r\n');
      }
    });
  });
  server.on('tlsClientError',()=>{});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const pdf=Buffer.from('%PDF-1.4\n% smtp-test\n%%EOF\n');
  const script=`
    const {smtpSender}=require('./dist/mail/dispatcher');
    smtpSender({host:'127.0.0.1',port:Number(process.env.TEST_SMTP_PORT),secure:true,from:'sender@example.test',to:'receiver@example.test',sendExisting:true,maxPerRun:1})({file:'fixture.pdf',name:'fixture.pdf',buffer:Buffer.from(process.env.TEST_PDF,'base64'),hash:'abc123'}).catch(error=>{console.error(error.message);process.exitCode=1;});
  `;
  const child=spawn(process.execPath,['-e',script],{cwd:path.resolve(__dirname,'../..'),env:{...process.env,NODE_EXTRA_CA_CERTS:cert,TEST_SMTP_PORT:String(server.address().port),TEST_PDF:pdf.toString('base64')},stdio:['ignore','pipe','pipe']});
  let error='';child.stderr.on('data',chunk=>error+=chunk);
  const code=await new Promise(resolve=>child.once('exit',resolve));
  assert.equal(code,0,error);
  assert.match(message,/Content-Type: application\/pdf; name=fixture\.pdf/i);
  assert.match(message,/filename=fixture\.pdf/i);
  assert.ok(message.includes(pdf.toString('base64')));
  assert.match(message,/To: receiver@example\.test/i);
});
