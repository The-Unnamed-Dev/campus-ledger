import 'reflect-metadata';
import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { configureApp } from './bootstrap.js';
import { ConfigValidationError, loadConfig, type AppConfig } from './config/env.js';
import { redactSensitive } from './common/logging/redact.js';

/**
 * 进程入口。
 *
 * 配置在进入 Nest 启动流程之前先校验一次：不合法时只输出一行可读的原因，
 * 而不是让框架抛一大堆内部堆栈。校验失败即非零退出，进程不会进入监听状态。
 */
async function bootstrap(): Promise<void> {
  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (error: unknown) {
    const message =
      error instanceof ConfigValidationError ? error.message : '读取配置时发生未预期异常';
    console.error(redactSensitive(`启动失败：${message}`));
    process.exitCode = 1;
    return;
  }

  const app = await NestFactory.create(AppModule, { rawBody: true });
  configureApp(app);
  await app.listen(config.port);
  new Logger('Bootstrap').log(`服务已启动，监听端口 ${config.port}（${config.nodeEnv}）`);
}

bootstrap().catch((error: unknown) => {
  // 启动失败必须以非零码退出，否则容器与流水线会当作启动成功
  const message = error instanceof Error ? error.message : String(error);
  console.error(redactSensitive(`启动失败：${message}`));
  process.exitCode = 1;
});
