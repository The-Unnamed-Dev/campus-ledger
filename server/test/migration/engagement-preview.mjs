import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Test } from '@nestjs/testing';
import { clearInterval, setInterval } from 'node:timers';
import { startInstance } from '../../scripts/db/instance.mjs';
import { migrate } from '../../scripts/db/command.mjs';

// Explicit local/test preview. Never uses the application's configured database.
const root = fileURLToPath(new URL('../../', import.meta.url));
let instance, app, stopping = false, watcher;
async function close() {
  if (stopping) return;
  stopping = true; clearInterval(watcher);
  try { await app?.close(); } finally { await instance?.dispose(); }
  console.log('PREVIEW_STOPPED');
}
try {
  const stopFile = process.env.ENGAGEMENT_PREVIEW_STOP;
  if (!stopFile || existsSync(stopFile)) throw new Error('请提供尚不存在的独占停止标记文件路径');
  instance = await startInstance({ controlSocketTimeoutMs: 180000 });
  const database = await instance.createDatabase();
  const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: instance.url(database) };
  delete env.MIGRATION_DATABASE_URL; delete env.SHADOW_DATABASE_URL;
  const deployed = await migrate({ root, env }); assert.equal(deployed.code, 0, '预览数据库迁移失败');
  process.env.NODE_ENV = 'test'; process.env.PORT = '8096'; process.env.ENGAGEMENT_ENABLED = 'true'; process.env.IMPORT_CONFIRM_ENABLED = 'true';
  process.env.DATABASE_URL = await instance.runtimeUrl(database);
  process.env.DB_AUTH_RSA_PUBLIC_KEY = (await instance.query(database, "SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'"))[0].Value;
  const code = file => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const { AppModule } = await code('app.module.js');
  const { configureApp } = await code('bootstrap.js');
  const { AUTH_CONFIG } = await code('auth/auth-config.js');
  const { PasswordHasher } = await code('auth/password-hasher.js');
  const { PrismaService } = await code('prisma/prisma.service.js');
  const { LEDGER_CAPABILITY } = await code('ledger/ledger-capability.js');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AUTH_CONFIG).useValue({ mode: 'disabled', activeKeyId: 'preview', keys: new Map([['preview', randomBytes(32)]]) })
    .overrideProvider(LEDGER_CAPABILITY).useValue({ mutationsEnabled: true }).compile();
  app = module.createNestApplication(); app.useLogger(false); configureApp(app);
  let dropped = false;
  if (process.argv.includes('--drop-first-checkin-response')) app.use((req, res, next) => {
    const json = res.json.bind(res);
    res.json = body => {
      if (!dropped && req.method === 'POST' && req.path === '/engagement/check-ins' && res.statusCode === 200) {
        dropped = true;
        console.log('PREVIEW_INJECTED_COMMITTED_RESPONSE_LOSS');
        // Keep the response pending beyond the App's request budget. Immediate
        // connection reset can be transparently replayed by native OkHttp before
        // JavaScript sees a failure, which would not exercise the pending UI.
        res.setTimeout(30000, () => res.destroy()); return res;
      }
      return json(body);
    };
    next();
  });
  const passwordHash = await app.get(PasswordHasher).hash('Review96!Only');
  for (const account of ['issue96_review', 'issue96_other']) {
    await app.get(PrismaService).user.create({ data: { id: randomBytes(16).toString('hex'), account, passwordHash } });
  }
  await instance.query(database, 'UPDATE engagement_control SET started_at=UTC_TIMESTAMP(3) WHERE id=1');
  await app.listen(8096, '127.0.0.1');
  console.log('PREVIEW_READY http://127.0.0.1:8096 (isolated synthetic account)');
  watcher = setInterval(() => {
    if (existsSync(stopFile)) close().catch(() => { process.exitCode = 1; });
  }, 1000);
  process.on('SIGINT', () => { close().catch(() => { process.exitCode = 1; }); });
  process.on('SIGTERM', () => { close().catch(() => { process.exitCode = 1; }); });
} catch {
  console.error('PREVIEW_FAILED (no credentials or raw database error logged)');
  process.exitCode = 1;
  await close();
}
