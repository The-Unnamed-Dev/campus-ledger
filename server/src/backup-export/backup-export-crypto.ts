import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const MAGIC = Buffer.from('CLAE1', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function sha256Hex(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function requestFingerprint(key: string, parts: unknown[]): string {
  return createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
}

export function decodeMasterKey(encoded: string | undefined): Buffer {
  if (!encoded) {
    throw new Error('BACKUP_EXPORT_ENCRYPTION_KEY 未配置');
  }
  const key = Buffer.from(encoded, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== encoded) {
    throw new Error('BACKUP_EXPORT_ENCRYPTION_KEY 无效');
  }
  return key;
}

export function sealAccountExport(plaintext: Buffer, masterKey: Buffer, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, tag, encrypted]);
}

export function openAccountExport(sealed: Buffer, masterKey: Buffer, aad: string): Buffer {
  const minLength = MAGIC.length + IV_BYTES + TAG_BYTES;
  if (sealed.length < minLength || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('导出密文头部无效');
  }
  const ivStart = MAGIC.length;
  const tagStart = ivStart + IV_BYTES;
  const dataStart = tagStart + TAG_BYTES;
  const decipher = createDecipheriv('aes-256-gcm', masterKey, sealed.subarray(ivStart, tagStart), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(sealed.subarray(tagStart, dataStart));
  return Buffer.concat([decipher.update(sealed.subarray(dataStart)), decipher.final()]);
}
