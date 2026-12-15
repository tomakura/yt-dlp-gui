import fs from 'node:fs';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export async function downloadFile(url: string, destination: string, signal?: AbortSignal,
  progress?: (percent: number, downloaded: number, total: number, speed: number) => void) {
  try {
    for (let redirects = 0; redirects <= 10; redirects++) {
      const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        https.get(url, { signal }, resolve).on('error', reject);
      });
      const { statusCode = 0, headers } = response;
      if (statusCode !== 200) {
        response.resume();
        if (statusCode >= 300 && statusCode < 400 && headers.location) {
          url = new URL(headers.location, url).href;
          continue;
        }
        throw new Error(`HTTP ${statusCode}`);
      }
      const total = Number(headers['content-length'] || 0);
      const start = Date.now();
      let downloaded = 0;
      let last = 0;
      response.on('data', (chunk: Buffer) => {
        downloaded += chunk.length;
        const now = Date.now();
        if (now - last >= 100 || downloaded === total) {
          progress?.(total ? Math.round(downloaded * 100 / total) : -1, downloaded, total,
            downloaded * 1000 / Math.max(1, now - start));
          last = now;
        }
      });
      await pipeline(response, fs.createWriteStream(destination, { flags: 'wx', mode: 0o755 }), { signal });
      if (!downloaded || (total && downloaded !== total)) throw new Error('Incomplete download');
      return;
    }
    throw new Error('Too many redirects');
  } catch (error) {
    if (signal?.aborted) throw new Error('Download cancelled');
    throw error;
  }
}

export async function installBinaries(files: [string, string][], signal?: AbortSignal) {
  for (const [staged] of files) {
    if (signal?.aborted) throw new Error('Download cancelled');
    await promisify(execFile)(staged, [files.length === 1 ? '--version' : '-version'],
      { timeout: 30000, windowsHide: true });
  }
  if (signal?.aborted) throw new Error('Download cancelled');
  if (files.length === 1) {
    await fs.promises.rename(...files[0]);
    return;
  }
  const backups = new Map<string, string>();
  const installed: string[] = [];
  try {
    for (const [staged, target] of files) {
      if (fs.existsSync(target)) {
        const backup = target + '.bak';
        if (fs.existsSync(backup)) throw new Error(`Backup already exists: ${backup}`);
        await fs.promises.rename(target, backup);
        backups.set(target, backup);
      }
      await fs.promises.rename(staged, target);
      installed.push(target);
    }
  } catch (error) {
    for (const target of installed) await fs.promises.unlink(target);
    for (const [target, backup] of backups) await fs.promises.rename(backup, target);
    throw error;
  }
  for (const backup of backups.values()) await fs.promises.unlink(backup);
}
