// Manual entry for the ledger complete-receipt cleanup (Spec 03 §7.2.6, §11.5).
// The running service already cleans hourly; this entry is for recovery after a
// LEDGER_RECEIPT_CLEANUP_FAILED / _OVERDUE alert. It reuses the compiled service method,
// only clears expired `result` columns and is safe to repeat. Run from the server directory
// after `npm run build`, with NODE_ENV and the runtime DATABASE_URL injected by protected config.
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const serverRoot = fileURLToPath(new URL('../../', import.meta.url));
// Bounded: each pass is itself capped, so a huge backlog stops here and is reported as incomplete.
const MAX_PASSES = 50;

let app;
try {
  if (process.argv.length !== 2 || !['development', 'test', 'production'].includes(process.env.NODE_ENV)) {
    throw new Error('usage');
  }
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import(pathToFileURL(resolve(serverRoot, 'dist/app.module.js')).href);
  const { LedgerCleanupService } = await import(pathToFileURL(resolve(serverRoot, 'dist/ledger/ledger-cleanup.service.js')).href);
  app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  const cleanup = app.get(LedgerCleanupService);
  let cleared = 0, complete = false;
  for (let pass = 0; pass < MAX_PASSES && !complete; pass++) {
    const result = await cleanup.cleanExpiredReceipts();
    cleared += result.cleared; complete = result.complete;
  }
  console.log(`ledger receipt cleanup: cleared=${cleared} complete=${complete}`);
  if (!complete) process.exitCode = 2;
} catch (error) {
  // Never print the raw error: driver messages may contain connection details.
  console.error(error?.message === 'usage'
    ? 'ledger receipt cleanup: 需在 server 目录以 NODE_ENV 与运行时 DATABASE_URL 执行，不接受参数'
    : 'ledger receipt cleanup failed');
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => { process.exitCode = 1; });
}
