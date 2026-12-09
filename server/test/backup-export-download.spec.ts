import { PassThrough, Readable, Writable } from 'node:stream';
import { sendBinaryStream } from '../src/backup-export/backup-export.controller.js';

const payload = Buffer.alloc(279, 0x61);

function download(stream: Readable, write: (response: Writable, chunk: Buffer) => void) {
  const response = Object.assign(new Writable({
    write(chunk: Buffer, _encoding, callback) {
      write(this, chunk);
      callback();
    },
  }), { statusCode: 0, setHeader: () => undefined });

  return sendBinaryStream(response, {
    filename: 'export.enc', contentType: 'application/octet-stream', bytes: payload.length, stream,
  });
}

describe('backup and account export transfer results', () => {
  it('finishes the HTTP response before a peer that has the entire body can close early', async () => {
    const source = new PassThrough();
    const received: Buffer[] = [];
    source.write(payload);
    setImmediate(() => source.end());

    const result = await download(source, (response, chunk) => {
      received.push(chunk);
      queueMicrotask(() => {
        if (!response.writableEnded) response.destroy();
      });
    });

    expect(Buffer.concat(received)).toEqual(payload);
    expect(result).toBeNull();
  });

  it('cancels the source and records a peer that disconnects with only part of the body', async () => {
    const source = new PassThrough();
    source.write(payload.subarray(0, 128));
    setImmediate(() => source.write(payload.subarray(128)));
    const received: Buffer[] = [];

    const result = await download(source, (response, chunk) => {
      received.push(chunk);
      response.destroy();
    });

    expect(Buffer.concat(received)).toEqual(payload.subarray(0, 128));
    expect(result).toBe('transfer_aborted');
    expect(source.destroyed).toBe(true);
    expect(source.readableEnded).toBe(false);
  });

  it.each([128, 280])('records an artifact with %i bytes as corrupted', async (length) => {
    const source = Readable.from([Buffer.alloc(length)]);
    const received: Buffer[] = [];

    const result = await download(source, (_response, chunk) => received.push(chunk));

    expect(received).toHaveLength(0);
    expect(result).toBe('artifact_corrupted');
  });

  it('records a read error as corruption even with the declared bytes already read', async () => {
    const source = new PassThrough();
    source.write(payload);
    setImmediate(() => source.destroy(new Error('read failure')));
    const received: Buffer[] = [];

    const result = await download(source, (_response, chunk) => received.push(chunk));

    expect(received).toHaveLength(0);
    expect(result).toBe('artifact_corrupted');
  });
});
