import sharp from 'sharp';

sharp.cache(false);
sharp.concurrency(1);
process.once('disconnect', () => process.exit(1));
setTimeout(() => process.exit(1), 5000).unref();
let handled = false;
process.on('message', async (message) => {
  if (handled) return;
  handled = true;
  try {
    const input = Buffer.from(message.bytes, 'base64');
    if (input.length > 2097152 || !['image/png', 'image/jpeg'].includes(message.mime)) throw new Error();
    const png = input.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    const jpeg = input.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
    if ((message.mime === 'image/png' && !png) || (message.mime === 'image/jpeg' && !jpeg)) throw new Error();
    if (input.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
      for (let offset = 8; offset + 12 <= input.length;) {
        const length = input.readUInt32BE(offset);
        if (length > input.length - offset - 12 || input.toString('ascii', offset + 4, offset + 8) === 'acTL') throw new Error();
        offset += length + 12;
      }
    }
    const image = sharp(input, { limitInputPixels: 16777216, failOn: 'warning', sequentialRead: true });
    const meta = await image.metadata();
    if (!['png', 'jpeg'].includes(meta.format) || `image/${meta.format}` !== message.mime ||
      !meta.width || !meta.height || meta.width > 4096 || meta.height > 4096 ||
      (meta.pages ?? 1) !== 1) throw new Error();
    const output = await image.rotate().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
      .png().toBuffer();
    if (output.length > 2097152) throw new Error();
    process.send?.({ bytes: output.toString('base64') }, () => process.exit(0));
  } catch { process.send?.({ invalid: true }, () => process.exit(0)); }
});
