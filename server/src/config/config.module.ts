import { Global, Module } from '@nestjs/common';
import { APP_CONFIG, loadConfig, type AppConfig } from './env.js';

/**
 * 把校验过的配置作为单例注入全应用。
 *
 * loadConfig 在模块实例化时立即执行，因此配置缺失或非法会让应用**启动阶段**失败，
 * 而不是等到第一个请求进来。
 */
@Global()
@Module({
  providers: [
    {
      provide: APP_CONFIG,
      useFactory: (): AppConfig => loadConfig(),
    },
  ],
  exports: [APP_CONFIG],
})
export class AppConfigModule {}
