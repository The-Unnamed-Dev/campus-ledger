// Run from the preserved budget-capable build during rollback, with the runtime DB configuration.
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../dist/app.module.js';
import { BudgetCleanupService } from '../../dist/budgets/budget-cleanup.service.js';

let app;
try {
  if (process.argv.length !== 2 || !['development', 'test', 'production'].includes(process.env.NODE_ENV)) {
    console.error('用法：在已构建的 server 目录配置 NODE_ENV 与运行时数据库后执行，不接受参数');
    process.exitCode = 1;
  } else {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const result = await app.get(BudgetCleanupService).cleanExpiredReceipts();
    console.log(`budget receipt cleanup: cleared=${result.cleared} complete=${result.complete}`);
    if (!result.complete) process.exitCode = 2;
  }
} catch {
  console.error('budget receipt cleanup failed');
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => { process.exitCode = 1; });
}
