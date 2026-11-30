import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

export function credentialEnvironment(): string {
  const value = process.env.NODE_ENV;
  if (value !== 'development' && value !== 'test' && value !== 'production') throw new ServiceUnavailableException();
  return value;
}

export function credentialFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** The encryption key is a deployment secret, independent of model and login credentials. */
@Injectable()
export class AiCredentialCrypto {
  private master(): Buffer {
    const encoded = process.env.AI_CREDENTIAL_ENCRYPTION_KEY ?? '';
    const key = Buffer.from(encoded, 'base64url');
    if (key.length !== 32 || key.toString('base64url') !== encoded) throw new ServiceUnavailableException();
    return key;
  }

  seal(key: string, environment: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.master(), nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(`campus-ledger:ai-credential:v1:${environment}`));
    const ciphertext = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
    return ['v1', nonce.toString('base64url'), ciphertext.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
  }

  open(envelope: string, environment: string): string {
    try {
      const [version, nonce, ciphertext, tag, extra] = envelope.split('.');
      if (version !== 'v1' || !nonce || !ciphertext || !tag || extra !== undefined) throw new Error();
      const iv = Buffer.from(nonce, 'base64url'), data = Buffer.from(ciphertext, 'base64url'), authTag = Buffer.from(tag, 'base64url');
      if (iv.length !== 12 || authTag.length !== 16 || data.length < 16 || data.length > 256 ||
        iv.toString('base64url') !== nonce || data.toString('base64url') !== ciphertext || authTag.toString('base64url') !== tag) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', this.master(), iv, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(`campus-ledger:ai-credential:v1:${environment}`));
      decipher.setAuthTag(authTag);
      const key = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      if (!/^[A-Za-z0-9_-]{16,256}$/.test(key)) throw new Error();
      return key;
    } catch {
      // Never expose crypto errors, encrypted values, or candidate credentials through exception chains.
      throw new ServiceUnavailableException();
    }
  }

  digest(value: string): string {
    return createHmac('sha256', this.master()).update('ai-credential-operation:v1:').update(value).digest('hex');
  }
}
