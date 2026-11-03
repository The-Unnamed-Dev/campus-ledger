import sharp from 'sharp';
import { AvatarDecoder } from '../../src/users/avatar-decoder.js';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import { crc32 } from 'node:zlib';

describe('真实独立进程图片规范化', () => {
  const decoder = new AvatarDecoder();
  it('JPEG 真实解码、去除元数据并转换为不放大的 PNG', async () => {
    const input = await sharp({ create: { width: 1024, height: 600, channels: 3, background: '#123456' } })
      .withMetadata({ exif: { IFD0: { Artist: 'SYNTHETIC_PRIVATE_ARTIST' } } }).jpeg().toBuffer();
    const output = await decoder.decode(input, 'image/jpeg');
    const meta = await sharp(output).metadata();
    expect(meta.format).toBe('png'); expect(meta.width).toBe(512); expect(meta.height).toBe(300);
    expect(meta.exif).toBeUndefined(); expect(meta.icc).toBeUndefined();
    expect(output.includes(Buffer.from('SYNTHETIC_PRIVATE_ARTIST'))).toBe(false);
  });
  it('小 PNG 不放大，拒绝 MIME 伪造及截断文件', async () => {
    const png = await sharp({ create: { width: 20, height: 10, channels: 4, background: '#123456' } }).png().toBuffer();
    expect((await sharp(await decoder.decode(png, 'image/png')).metadata()).width).toBe(20);
    await expect(decoder.decode(png, 'image/jpeg')).rejects.toMatchObject({ status: 400 });
    await expect(decoder.decode(png.subarray(0, 25), 'image/png')).rejects.toMatchObject({ status: 400 });
  });
  it('拒绝空、SVG、伪 PNG、超过 2 MiB 和超宽图片', async () => {
    for (const [input, mime] of [[Buffer.alloc(0), 'image/png'], [Buffer.from('<svg/>'), 'image/svg+xml'],
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/png'],
      [Buffer.from('not PNG'), 'image/png'], [Buffer.alloc(2097153), 'image/png']] as const)
      await expect(decoder.decode(input, mime)).rejects.toMatchObject({ status: 400 });
    const wide = await sharp({ create: { width: 4097, height: 1, channels: 3, background: 'red' } }).png().toBuffer();
    await expect(decoder.decode(wide, 'image/png')).rejects.toMatchObject({ status: 400 });
  });
  it('拒绝缺失或截断 IEND、残缺块边界和结束块后的尾随数据', async () => {
    const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } }).png().toBuffer();
    expect(png.toString('ascii', png.length - 8, png.length - 4)).toBe('IEND');
    const withoutEnd = png.subarray(0, -12);
    for (const bytes of [withoutEnd, ...Array.from({ length: 11 }, (_, index) => png.subarray(0, -index - 1)),
      Buffer.concat([png, Buffer.from([0])])])
      await expect(decoder.decode(bytes, 'image/png')).rejects.toMatchObject({ status: 400 });
    expect((await decoder.decode(png, 'image/png')).length).toBeGreaterThan(0);
    const corruptEnd = Buffer.from(png); corruptEnd[corruptEnd.length - 1] = corruptEnd[corruptEnd.length - 1]! ^ 1;
    await expect(decoder.decode(corruptEnd, 'image/png')).rejects.toMatchObject({ status: 400 });
    const invalidEnd = Buffer.alloc(13); invalidEnd.writeUInt32BE(1); invalidEnd.write('IEND', 4);
    invalidEnd.writeUInt32BE(crc32(invalidEnd.subarray(4, 9)), 9);
    await expect(decoder.decode(Buffer.concat([withoutEnd, invalidEnd]), 'image/png')).rejects.toMatchObject({ status: 400 });
    const header = png.subarray(8, 33);
    await expect(decoder.decode(Buffer.concat([png.subarray(0, 33), header, png.subarray(33)]), 'image/png')).rejects.toMatchObject({ status: 400 });
  });
  it('挂起解码进程 5 秒后被终止，期间拒绝超过两项并发', async () => {
    const children: ChildProcess[] = [];
    class HangingDecoder extends AvatarDecoder {
      protected override startWorker() {
        const child = fork(fileURLToPath(new URL('./hanging-worker.mjs', import.meta.url)), [], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        children.push(child); return child;
      }
    }
    const hanging = new HangingDecoder(), start = Date.now();
    const calls = [hanging.decode(Buffer.from('image'), 'image/png'), hanging.decode(Buffer.from('image'), 'image/png')];
    await expect(hanging.decode(Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 503 });
    const outcomes = await Promise.allSettled(calls);
    expect(outcomes.every((result) => result.status === 'rejected')).toBe(true);
    expect(Date.now() - start).toBeGreaterThanOrEqual(4900);
    expect(Date.now() - start).toBeLessThan(9000);
    expect(children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true);
  });
  it('拒绝 PNG 动画控制块，不将动图静默截为第一帧', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } }).png().toBuffer();
    const animation = Buffer.alloc(20); animation.writeUInt32BE(8); animation.write('acTL', 4, 'ascii');
    animation.writeUInt32BE(2, 8);
    // Even a corrupt animation control block must be rejected before publishing a still image.
    const animated = Buffer.concat([png.subarray(0, 33), animation, png.subarray(33)]);
    await expect(decoder.decode(animated, 'image/png')).rejects.toMatchObject({ status: 400 });
  });
  it('合法最大像素边界可规范化为 512 像素头像', async () => {
    const input = await sharp({ create: { width: 4096, height: 4096, channels: 4, background: '#234567' } }).png().toBuffer();
    const output = await decoder.decode(input, 'image/png');
    const meta = await sharp(output).metadata();
    expect(meta.width).toBe(512); expect(meta.height).toBe(512);
  });
  it('结果先到但成功退出回调晚于预算时，仍拒绝发布', async () => {
    jest.useFakeTimers();
    class LateExit extends AvatarDecoder {
      protected override startWorker(): ChildProcess {
        const child = Object.assign(new EventEmitter(), {
          send: () => { setTimeout(() => child.emit('message', { bytes: Buffer.from('image').toString('base64') }), 10); },
          // Simulate an already-exited OS process whose exit event has not yet reached Node.
          kill: () => { setTimeout(() => child.emit('close', 0), 1); return false; },
        });
        return child as unknown as ChildProcess;
      }
    }
    try {
      const assertion = expect(new LateExit().decode(Buffer.from('image'), 'image/png')).rejects.toMatchObject({ status: 503 });
      await jest.advanceTimersByTimeAsync(5001); await assertion;
    } finally { jest.useRealTimers(); }
  });
  it('进程退出后仍等待 IPC 数据收齐，不丢弃预算内的合法结果', async () => {
    jest.useFakeTimers();
    class BufferedExit extends AvatarDecoder {
      protected override startWorker(): ChildProcess {
        const events = new EventEmitter();
        return Object.assign(events, {
          send: () => {
            setTimeout(() => events.emit('exit', 0), 20);
            setTimeout(() => events.emit('message', { bytes: Buffer.from('complete image').toString('base64') }), 30);
            setTimeout(() => events.emit('close', 0), 40);
          }, kill: () => false,
        }) as unknown as ChildProcess;
      }
    }
    try {
      const assertion = expect(new BufferedExit().decode(Buffer.from('image'), 'image/png')).resolves.toEqual(Buffer.from('complete image'));
      await jest.advanceTimersByTimeAsync(40); await assertion;
    } finally { jest.useRealTimers(); }
  });
});
