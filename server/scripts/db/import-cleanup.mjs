import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../dist/app.module.js';
import { ImportCleanupService } from '../../dist/imports/import-cleanup.service.js';

let app;
try {
  if (process.argv.length !== 2 || !['development', 'test', 'production'].includes(process.env.NODE_ENV)) {
    console.error('配置 NODE_ENV 与运行时数据库后执行，不接受参数'); process.exitCode = 1;
  } else {
    app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const result = await app.get(ImportCleanupService).run();
    console.log(`import cleanup: cleared=${result.cleared} complete=${result.complete}`);
    if (!result.complete) process.exitCode = 2;
  }
} catch { console.error('import cleanup failed'); process.exitCode = 1; }
finally { await app?.close().catch(() => { process.exitCode = 1; }); }
