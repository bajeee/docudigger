import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

export function booleanValue(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (/^(true|1|yes|on)$/i.test(String(value))) return true;
  if (/^(false|0|no|off)$/i.test(String(value))) return false;
  throw new Error('Invalid boolean setting (expected true or false)');
}
export function integerValue(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Invalid integer setting (expected ${min}–${max})`);
  return n;
}
export function secret(name: string): string | undefined {
  const file = process.env[`${name}_FILE`];
  if (file && process.env[name]) throw new Error(`Set only ${name} or ${name}_FILE`);
  return file ? fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '') : process.env[name];
}
export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}
export function atomicWrite(file: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
