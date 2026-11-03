import { Injectable } from '@nestjs/common';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { profileInvalid, profileUnavailable } from './profile-error.js';

@Injectable()
export class AvatarDecoder {
  private active = 0;
  protected startWorker(): ChildProcess {
    return fork(fileURLToPath(new URL('./avatar-worker.mjs', import.meta.url)), [], {
      execArgv: ['--max-old-space-size=96'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
      env: { PATH: process.env['PATH'], SystemRoot: process.env['SystemRoot'], TEMP: process.env['TEMP'],
        TMP: process.env['TMP'], MALLOC_ARENA_MAX: '2' },
    });
  }
  async decode(input: Buffer, mime: string): Promise<Buffer> {
    if (input.length === 0 || input.length > 2097152 || !['image/png', 'image/jpeg'].includes(mime)) throw profileInvalid();
    if (this.active >= 2) throw profileUnavailable();
    this.active++;
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        const started = Date.now();
        const child = this.startWorker();
        let result: Buffer | undefined, invalid = false, timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, Math.max(1, 5000 - (Date.now() - started)));
        child.on('message', (message: unknown) => {
          if (typeof message !== 'object' || !message) return;
          if ('invalid' in message) invalid = true;
          if ('bytes' in message && typeof message.bytes === 'string' && message.bytes.length < 2800000)
            result = Buffer.from(message.bytes, 'base64');
        });
        child.once('error', () => { clearTimeout(timer); reject(profileUnavailable()); });
        // Capacity is held until the native decoder process actually exits.
        child.once('close', (code) => {
          clearTimeout(timer);
          if (timedOut || Date.now() - started >= 5000) reject(profileUnavailable());
          else if (code === 0 && result?.length) resolve(result);
          else reject(invalid ? profileInvalid() : profileUnavailable());
        });
        child.send({ bytes: input.toString('base64'), mime }, (error) => {
          if (error && !timedOut) child.kill('SIGKILL');
        });
      });
    } finally { this.active--; }
  }
}
