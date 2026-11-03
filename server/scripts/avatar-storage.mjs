import { mkdir, writeFile, lstat, readdir, realpath } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve, join, isAbsolute, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const serverRoot = fileURLToPath(new URL('../', import.meta.url));

// Run initialization only against an explicitly configured, empty persistent directory.
try {
  const mode = process.argv[2];
  const raw = process.env.AVATAR_STORAGE_ROOT;
  if (process.argv.length !== 3 || !['init', 'check', 'collect'].includes(mode) || !raw || !isAbsolute(raw)) throw new Error();
  const root = resolve(raw);
  for (const forbidden of [resolve(serverRoot, '..'), tmpdir()]) {
    const name = relative(forbidden, root);
    if (name === '' || (name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name))) throw new Error();
  }
  if (mode === 'init') {
    if (!['development', 'test', 'production'].includes(process.env.NODE_ENV)) throw new Error();
    await mkdir(root, { mode: 0o700, recursive: true });
    if ((await lstat(root)).isSymbolicLink() || (await realpath(root)).toLowerCase() !== root.toLowerCase() || (await readdir(root)).length) throw new Error();
    if (process.platform === 'win32') {
      const identity = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      const sid = identity.stdout?.match(/S-1-5-[\d-]+/)?.[0];
      if (!sid) throw new Error();
      const acl = spawnSync('icacls.exe', [root, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)(F)`], { windowsHide: true, timeout: 3000 });
      if (acl.status !== 0) throw new Error();
    }
    const marker = { id: randomBytes(16).toString('hex'), environment: process.env.NODE_ENV };
    await writeFile(join(root, '.avatar-volume.json'), JSON.stringify(marker), { flag: 'wx', mode: 0o600 });
  }
  const { AvatarStorage } = await import(pathToFileURL(resolve(serverRoot, 'dist/users/avatar-storage.js')));
  const storage = new AvatarStorage();
  const config = await storage.config();
  if (mode === 'collect') {
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import(pathToFileURL(resolve(serverRoot, 'dist/app.module.js')));
    const { UsersService } = await import(pathToFileURL(resolve(serverRoot, 'dist/users/users.service.js')));
    const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    try { console.log(`回收资源数量：${await app.get(UsersService).collect(config)}`); }
    finally { await app.close(); }
  } else console.log('头像持久化目录校验通过（不输出路径或秘密）');
} catch { console.error('头像存储任务失败；请核对配置、目录权限、构建产物及恢复手册'); process.exitCode = 1; }
