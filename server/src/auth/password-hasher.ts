import { Inject, Injectable } from '@nestjs/common';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { unavailable } from './auth-error.js';

export const PASSWORD_ENGINE = Symbol('PASSWORD_ENGINE');
export type PasswordEngine = (password: Buffer, salt: Buffer) => Promise<Buffer>;
export const scryptEngine: PasswordEngine = (password, salt) => new Promise((resolve, reject) => {
  scrypt(password, salt, 64, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
    (error, result) => error ? reject(unavailable()) : resolve(result));
});

interface Job {
  password: Buffer;
  salt: Buffer;
  resolve: (value: Buffer) => void;
  reject: (reason: unknown) => void;
  timer?: NodeJS.Timeout;
}

@Injectable()
export class PasswordHasher {
  private active = 0;
  private readonly queue: Job[] = [];
  constructor(@Inject(PASSWORD_ENGINE) private readonly engine: PasswordEngine) {}

  async hash(password: string): Promise<string> {
    const salt = randomBytes(16);
    const result = await this.derive(password, salt);
    return ['scrypt', '1', '131072', '8', '1', salt.toString('hex'), result.toString('hex')].join('$');
  }

  async verify(password: string, record: string): Promise<boolean> {
    const parts = record.split('$');
    if (parts.length !== 7 || parts.slice(0, 5).join('$') !== 'scrypt$1$131072$8$1' ||
      !/^[a-f0-9]{32}$/.test(parts[5] ?? '') || !/^[a-f0-9]{128}$/.test(parts[6] ?? '')) throw unavailable();
    const actual = await this.derive(password, Buffer.from(parts[5]!, 'hex'));
    return timingSafeEqual(actual, Buffer.from(parts[6]!, 'hex'));
  }

  private derive(password: string, salt: Buffer): Promise<Buffer> {
    if (this.active >= 2 && this.queue.length >= 16) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      const job: Job = { password: Buffer.from(password, 'utf8'), salt, resolve, reject };
      if (this.active < 2) this.start(job);
      else {
        job.timer = setTimeout(() => {
          const index = this.queue.indexOf(job);
          if (index >= 0) this.queue.splice(index, 1);
          job.password.fill(0);
          reject(unavailable());
        }, 5000);
        this.queue.push(job);
      }
    });
  }

  private start(job: Job): void {
    clearTimeout(job.timer);
    this.active += 1;
    const deadline = setTimeout(() => job.reject(unavailable()), 10000);
    // 超时只结束等待；底层 scrypt 结束前仍占并发额度，不能形成无界后台派生。
    void Promise.resolve().then(() => this.engine(job.password, job.salt)).then(
      (result) => result.length === 64 ? job.resolve(result) : job.reject(unavailable()),
      () => job.reject(unavailable()),
    ).finally(() => {
      clearTimeout(deadline);
      job.password.fill(0);
      this.active -= 1;
      const next = this.queue.shift();
      if (next) this.start(next);
    });
  }
}
