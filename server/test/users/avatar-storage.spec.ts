import { randomBytes, createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, rm, lstat, mkdtemp, cp } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { AvatarStorage } from '../../src/users/avatar-storage.js';

describe('私有头像卷的真实文件边界', () => {
  const storage = new AvatarStorage();
  const parent = fileURLToPath(new URL('../../../../', import.meta.url));
  const root = resolve(parent, `.profile-storage-tests-${randomBytes(16).toString('hex')}`);
  const volume = randomBytes(16).toString('hex'), asset = randomBytes(16).toString('hex');
  const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('synthetic file fixture')]);
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const names = ['AVATAR_STORAGE_ROOT', 'AVATAR_STORAGE_CAPACITY_BYTES', 'AVATAR_STORAGE_PERSISTENT'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  beforeAll(async () => {
    await mkdir(root, { mode: 0o700 });
    if (process.platform === 'win32') {
      const who = await promisify(execFile)('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
      const sid = who.stdout.match(/S-1-5-[\d-]+/)![0];
      await promisify(execFile)('icacls.exe', [root, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)(F)`], { windowsHide: true });
    }
    await writeFile(join(root, '.avatar-volume.json'), JSON.stringify({ id: volume, environment: 'test' }), { mode: 0o600 });
    process.env['AVATAR_STORAGE_ROOT'] = root;
    process.env['AVATAR_STORAGE_CAPACITY_BYTES'] = '4194304';
    process.env['AVATAR_STORAGE_PERSISTENT'] = 'confirmed';
  });
  afterAll(async () => {
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    if (dirname(root) !== resolve(parent) || !(await lstat(root)).isDirectory()) throw new Error('测试目录归属不符');
    await rm(root, { recursive: true, force: true });
  });
  it('校验卷环境及容量，不接受临时/相对路径或不明确的持久化配置', async () => {
    const config = await storage.config(); expect(config.id).toBe(volume); expect(config.capacity).toBe(4194304n);
    for (const value of ['', '0', '-1', '2097151', 'Infinity', '1099511627777']) {
      process.env['AVATAR_STORAGE_CAPACITY_BYTES'] = value;
      await expect(storage.config()).rejects.toMatchObject({ status: 503 });
    }
    process.env['AVATAR_STORAGE_CAPACITY_BYTES'] = '4194304';
    delete process.env['AVATAR_STORAGE_PERSISTENT']; await expect(storage.config()).rejects.toMatchObject({ status: 503 });
    process.env['AVATAR_STORAGE_PERSISTENT'] = 'confirmed';
    process.env['AVATAR_STORAGE_ROOT'] = 'relative-path'; await expect(storage.config()).rejects.toMatchObject({ status: 503 });
    process.env['AVATAR_STORAGE_ROOT'] = root;
    await writeFile(join(root, '.avatar-volume.json'), JSON.stringify({ id: volume, environment: 'production' }));
    await expect(storage.config()).rejects.toMatchObject({ status: 503 });
    await writeFile(join(root, '.avatar-volume.json'), JSON.stringify({ id: volume, environment: 'test' }));
  });
  it('同步写入后发布，只有匹配 checksum 的完整文件可读', async () => {
    const config = await storage.config(); await storage.publish(config, asset, bytes);
    expect(await storage.read(config, asset, checksum)).toEqual(bytes);
    const corrupted = Buffer.from(bytes); corrupted[10] = corrupted[10]! ^ 1;
    await writeFile(join(root, `${asset}.png`), corrupted);
    await expect(storage.read(config, asset, checksum)).rejects.toMatchObject({ status: 503 });
    await writeFile(join(root, `${asset}.png`), bytes);
  });
  it('运行时及 init 拒绝仓库/临时目录普通与 ..foo 子目录，接受外部兄弟目录', async () => {
    const repo = fileURLToPath(new URL('../../../', import.meta.url));
    const script = join(repo, 'server/scripts/avatar-storage.mjs');
    for (const base of [repo, tmpdir()]) for (const prefix of ['avatar-probe-', '..avatars-']) {
      const candidate = join(base, `${prefix}${randomBytes(16).toString('hex')}`);
      await mkdir(candidate, { mode: 0o700 });
      try {
        process.env['AVATAR_STORAGE_ROOT'] = candidate;
        // Fully prepare a private valid volume so rejection cannot be attributed to a missing marker/ACL.
        if (process.platform === 'win32') {
          const who = await promisify(execFile)('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
          const sid = who.stdout.match(/S-1-5-[\d-]+/)![0];
          await promisify(execFile)('icacls.exe', [candidate, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)(F)`], { windowsHide: true });
        }
        await writeFile(join(candidate, '.avatar-volume.json'), JSON.stringify({ id: volume, environment: 'test' }));
        await expect(storage.config()).rejects.toMatchObject({ status: 503 });
        await rm(join(candidate, '.avatar-volume.json'));
        await expect(promisify(execFile)(process.execPath, [script, 'init'], { env: process.env, windowsHide: true })).rejects.toMatchObject({ code: 1 });
        await expect(lstat(join(candidate, '.avatar-volume.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        assert.equal(dirname(candidate), resolve(base));
        await rm(candidate, { recursive: true, force: true });
        process.env['AVATAR_STORAGE_ROOT'] = root;
      }
    }
    const sibling = join(parent, `..avatars-${randomBytes(16).toString('hex')}`);
    try {
      process.env['AVATAR_STORAGE_ROOT'] = sibling;
      await promisify(execFile)(process.execPath, [script, 'init'], { env: process.env, windowsHide: true });
      await expect(storage.config()).resolves.toMatchObject({ root: sibling });
    } finally {
      assert.equal(dirname(sibling), resolve(parent));
      await rm(sibling, { recursive: true, force: true });
      process.env['AVATAR_STORAGE_ROOT'] = root;
    }
  });
  it('不存在、路径穿越、错误摘要及伪文件目录均拒绝', async () => {
    const config = await storage.config();
    await expect(storage.read(config, randomBytes(16).toString('hex'), checksum)).rejects.toMatchObject({ status: 503 });
    await expect(storage.read(config, '../outside', checksum)).rejects.toMatchObject({ status: 503 });
    await expect(storage.read(config, asset, 'not a checksum')).rejects.toMatchObject({ status: 503 });
    const fake = randomBytes(16).toString('hex'); await mkdir(join(root, `${fake}.png`));
    await expect(storage.read(config, fake, checksum)).rejects.toMatchObject({ status: 503 });
    await expect(storage.remove(config, fake)).rejects.toMatchObject({ status: 503 });
  });
  it('真实 CLI 的 init/check 在无 dist、无 node_modules 的独立源码夹具中可用', async () => {
    const repo = fileURLToPath(new URL('../../../', import.meta.url));
    const fixture = await mkdtemp(join(repo, '.avatar-cli-'));
    const target = join(parent, `.avatar-cli-volume-${randomBytes(16).toString('hex')}`);
    try {
      await mkdir(join(fixture, 'server/scripts'), { recursive: true });
      await mkdir(join(fixture, 'server/src/users'), { recursive: true });
      await cp(join(repo, 'server/scripts/avatar-storage.mjs'), join(fixture, 'server/scripts/avatar-storage.mjs'));
      await cp(join(repo, 'server/src/users/avatar-volume.mjs'), join(fixture, 'server/src/users/avatar-volume.mjs'));
      for (const folder of ['dist', 'node_modules'])
        await expect(lstat(join(fixture, 'server', folder))).rejects.toMatchObject({ code: 'ENOENT' });
      const env = { ...process.env, AVATAR_STORAGE_ROOT: target };
      const cli = join(fixture, 'server/scripts/avatar-storage.mjs');
      for (const mode of ['init', 'check']) await promisify(execFile)(process.execPath, [cli, mode], { env, windowsHide: true });
      const before = await readFile(join(target, '.avatar-volume.json'), 'utf8');
      expect(JSON.parse(before)).toMatchObject({ environment: 'test', id: expect.stringMatching(/^[a-f0-9]{32}$/) });
      await expect(promisify(execFile)(process.execPath, [cli, 'init'], { env, windowsHide: true })).rejects.toMatchObject({ code: 1 });
      expect(await readFile(join(target, '.avatar-volume.json'), 'utf8')).toBe(before);
      for (const folder of ['dist', 'node_modules'])
        await expect(lstat(join(fixture, 'server', folder))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      assert.equal(dirname(fixture), resolve(repo)); assert.equal(dirname(target), resolve(parent));
      await rm(fixture, { recursive: true, force: true });
      await rm(target, { recursive: true, force: true });
    }
  });
  it('写入失败不覆盖已有暂存，资源大小不合法时不发布', async () => {
    const config = await storage.config(), other = randomBytes(16).toString('hex');
    const path = join(root, `${other}.pending`); await writeFile(path, 'owned staging');
    await expect(storage.publish(config, other, bytes)).rejects.toMatchObject({ status: 503 });
    expect(await readFile(path, 'utf8')).toBe('owned staging');
    await expect(storage.publish(config, asset, Buffer.alloc(0))).rejects.toMatchObject({ status: 503 });
    await expect(storage.publish(config, asset, Buffer.alloc(2097153))).rejects.toMatchObject({ status: 503 });
    await storage.remove(config, other);
  });
  it('只删除指定的登记文件，重复清理缺失文件安全', async () => {
    const config = await storage.config(); await writeFile(join(root, 'unregistered.txt'), 'keep');
    await storage.remove(config, asset); await storage.remove(config, asset);
    expect(await readFile(join(root, 'unregistered.txt'), 'utf8')).toBe('keep');
    await expect(storage.remove(config, '../outside')).rejects.toMatchObject({ status: 503 });
  });
  it('目录核验并发有界，避免读取请求无限创建 ACL 子进程', async () => {
    const first = storage.config(), second = storage.config();
    await expect(storage.config()).rejects.toMatchObject({ status: 503 });
    await expect(first).resolves.toMatchObject({ id: volume });
    await expect(second).resolves.toMatchObject({ id: volume });
    await expect(storage.config()).resolves.toMatchObject({ id: volume });
  });
});
