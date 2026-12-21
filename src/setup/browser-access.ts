import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { ChildProcess, spawn } from 'node:child_process';

export const browserAccessPort = 6080;
export interface BrowserAccess {
  display: string;
  password: string;
  close(): Promise<void>;
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function start(program: string, args: string[], children: ChildProcess[], stdio: 'ignore' | ['ignore', 'ignore', 'ignore', 'pipe'] = 'ignore'): ChildProcess {
  const child = spawn(program, args, { stdio });
  // Readiness checks below report a safe diagnosis if a binary is missing.
  child.on('error', () => {});
  children.push(child);
  return child;
}

function displayNumber(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('Virtual display did not start')), 10000);
    const fail = () => { clearTimeout(timer); reject(new Error('Could not launch virtual display')); };
    child.once('error', fail);
    child.once('exit', fail);
    const output = child.stdio[3];
    if (!output || !('on' in output)) return fail();
    output.on('data', data => {
      text += data.toString();
      const m = /^(\d+)\s*$/.exec(text);
      if (m) { clearTimeout(timer); resolve(':' + m[1]); }
    });
  });
}

async function waitForPort(port: number, child: ChildProcess): Promise<void> {
  for (let i = 0; i < 80; i++) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error('Local browser access process exited');
    const ready = await new Promise<boolean>(resolve => {
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.setTimeout(300);
      const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.once('timeout', () => done(false));
    });
    // Let an existing-port collision fail rather than adopting another service.
    if (ready) { await sleep(100); if (child.exitCode === null && child.signalCode === null) return; }
    await sleep(100);
  }
  throw new Error('Local browser access did not become ready');
}

/** One-time noVNC access inside the setup-only Docker container. Host port must
 * be explicitly published on 127.0.0.1 by the user; no normal service ports. */
export async function startBrowserAccess(): Promise<BrowserAccess> {
  const children: ChildProcess[] = [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docudigger-login-'));
  // VNC password authentication uses eight significant characters. Never put
  // the password into process arguments, the URL, logs or the persistent volume.
  const password = randomBytes(6).toString('base64url');
  const passwordFile = path.join(dir, 'vnc-password');
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const child of children.reverse()) if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await sleep(150);
    for (const child of children) if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
  };
  try {
    await fs.writeFile(passwordFile, password + '\n', { mode: 0o600, flag: 'wx' });
    const xvfb = start('Xvfb', ['-displayfd', '3', '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], children, ['ignore', 'ignore', 'ignore', 'pipe']);
    const display = await displayNumber(xvfb);
    const vnc = start('x11vnc', ['-norc', '-display', display, '-localhost', '-rfbport', '5900', '-passwdfile', passwordFile, '-forever', '-nevershared', '-quiet'], children);
    await waitForPort(5900, vnc);
    const web = start('websockify', ['--web', '/usr/share/novnc', String(browserAccessPort), '127.0.0.1:5900'], children);
    await waitForPort(browserAccessPort, web);
    return { display, password, close };
  } catch (error) {
    await close();
    throw error;
  }
}
