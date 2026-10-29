import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaClient } from '../generated/prisma/client.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { redactSensitive } from '../common/logging/redact.js';
import { ReadyTimeoutError } from './ready-timeout.error.js';

/**
 * Prisma 客户端封装。
 *
 * 三个刻意的设计：
 * 1. 不在启动时连接数据库。连接是惰性的，数据库不可用时进程照样起来，
 *    由 /readyz 返回 503 表达「不可接收流量」——这是 /healthz 与 /readyz 语义分离的前提。
 * 2. 显式在 onModuleDestroy 释放连接池，配合 main 里的 enableShutdownHooks，
 *    保证进程退出时不留悬挂连接。
 * 3. 连接、取连接、池大小三项参数全部显式传入，不吃驱动默认值
 *    （spec_01 第 6.1 节：不得依赖未核实的驱动默认值）。
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    super({
      adapter: new PrismaMariaDb({
        host: config.db.host,
        port: config.db.port,
        user: config.db.user,
        password: config.db.password,
        database: config.db.database,
        connectTimeout: config.db.connectTimeoutMs,
        acquireTimeout: config.db.acquireTimeoutMs,
        connectionLimit: config.db.poolSize,
      }),
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /**
   * 就绪探针：在给定预算内确认数据库可用。
   *
   * 预算由调用方传入（来自配置，不写死），保证 /readyz 一定有界返回—
   * spec_01 第 6.1、6.3 节的要求。
   *
   * 超时只是让调用方先拿到结论，驱动侧的连接尝试仍在继续。
   * 因此超时后追加一次「后续结果」记录：把真实失败原因补进日志，
   * 否则日志里只剩 READY_TIMEOUT，分不清是连不上还是慢。
   */
  async isReady(timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const probe = this.$queryRaw`SELECT 1`;

    try {
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new ReadyTimeoutError(timeoutMs));
        }, timeoutMs);
      });
      await Promise.race([probe, deadline]);
      return true;
    } catch (error: unknown) {
      this.logger.warn(`就绪检查未通过（${describeError(error)}）`);
      if (timedOut) {
        // 预算已到但底层调用尚未结束：等它自己返回后再补一条，
        // 这条日志才是「为什么不可用」的答案（连接被拒 / 认证失败 / 池耗尽）。
        void probe.then(
          () => this.logger.warn('就绪检查超时后底层探测成功：预算偏紧，考虑调大 DB_READY_TIMEOUT_MS'),
          (late: unknown) => this.logger.warn(`就绪检查超时，底层随后失败（${describeError(late)}）`),
        );
      }
      return false;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}

/**
 * 把异常收窄成可安全记录的描述：错误码 + 脱敏后的简要说明。
 *
 * 只记 code 不够用——Prisma 会把驱动异常统一包成 P2010，
 * 真正的原因（连接被拒/认证失败/池耗尽）只在 message 里。
 * message 先过 redactSensitive 再截断，避免带出账号与连接串。
 */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return '原因未知';
  }

  const parts: string[] = [];
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && code !== '') {
    parts.push(`code=${code}`);
  }

  const summary = summarize(error.message);
  if (summary !== '') {
    parts.push(`说明=${summary}`);
  }

  return parts.length > 0 ? parts.join(' ') : `类型=${error.name}`;
}

/** Prisma 的 message 前面是 `Invalid ... invocation:` 与空行，真正的原因在 `Message:` 之后。 */
function summarize(message: string): string {
  const cleaned = redactSensitive(message).replace(/\s+/g, ' ').trim();
  const marker = 'Message: `';
  const index = cleaned.indexOf(marker);
  const text = index >= 0 ? cleaned.slice(index + marker.length) : cleaned;
  // Prisma 的 message 用反引号包住原因，截断后常残留尾部反引号
  return text.replace(/`+$/, '').slice(0, 120);
}
