import { createHash, createHmac, randomBytes } from 'node:crypto';
import { unavailable } from './auth-error.js';

const TEMPLATES = {
  registration: '100001',
  'password-reset': '100003',
  'password-change': '100005',
  binding: '100004',
  'rebind-old': '100005',
  'rebind-new': '100002',
} as const;

export type PhoneVerificationPurpose = keyof typeof TEMPLATES;

export interface PhoneVerificationMessage {
  challengeId: string;
  phone: string;
  code: string;
  purpose: PhoneVerificationPurpose;
}

export interface PhoneVerificationDelivery {
  deliver(message: PhoneVerificationMessage, signal: AbortSignal): Promise<void>;
}

export interface PnvsDeliveryConfig {
  accessKeyId: string;
  accessKeySecret: string;
  allowedTestPhone?: string;
}

const HOST = 'dypnsapi.aliyuncs.com';
const SIGN_NAME = '恒创联众';
const ALGORITHM = 'ACS3-HMAC-SHA256';
const MAX_RESPONSE_BYTES = 16_384;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function encodeQueryValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function accepted(response: Response): Promise<boolean> {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    return false;
  }

  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > bytes.byteLength) {
        await reader.cancel();
        return false;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  return result !== null && typeof result === 'object' && !Array.isArray(result)
    && 'Code' in result && result.Code === 'OK' && 'Success' in result && result.Success === true;
}

export class PnvsDelivery implements PhoneVerificationDelivery {
  readonly #config: PnvsDeliveryConfig;

  constructor(config: PnvsDeliveryConfig, private readonly send: typeof fetch = fetch) {
    this.#config = { ...config };
  }

  async deliver(message: PhoneVerificationMessage, callerSignal: AbortSignal): Promise<void> {
    const { accessKeyId, accessKeySecret, allowedTestPhone } = this.#config;
    const { phone, code, challengeId, purpose } = message;
    if (callerSignal.aborted
      || (allowedTestPhone !== undefined && phone !== allowedTestPhone)
      || typeof accessKeyId !== 'string' || !/^[A-Za-z0-9]{1,128}$/.test(accessKeyId)
      || typeof accessKeySecret !== 'string' || !/^[!-~]{1,128}$/.test(accessKeySecret)
      || typeof phone !== 'string' || !/^\+861[3-9][0-9]{9}$/.test(phone)
      || typeof code !== 'string' || !/^[0-9]{6}$/.test(code)
      || typeof challengeId !== 'string' || !/^[a-f0-9]{32}$/.test(challengeId)
      || typeof purpose !== 'string' || !Object.hasOwn(TEMPLATES, purpose)) {
      throw unavailable();
    }

    try {
      const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(5000)]);
      const params = new URLSearchParams({
        AutoRetry: '0',
        CountryCode: '86',
        Interval: '60',
        OutId: challengeId,
        PhoneNumber: phone.slice(3),
        ReturnVerifyCode: 'false',
        SignName: SIGN_NAME,
        TemplateCode: TEMPLATES[purpose],
        TemplateParam: JSON.stringify({ code, min: '5' }),
        ValidTime: '300',
      });
      // PNVS RPC parameters are query values. ACS3 signs their exact RFC 3986 encoding.
      params.sort();
      const query = Array.from(params, ([key, value]) => `${encodeQueryValue(key)}=${encodeQueryValue(value)}`).join('&');
      const headers = {
        host: HOST,
        'x-acs-action': 'SendSmsVerifyCode',
        'x-acs-content-sha256': sha256(''),
        'x-acs-date': new Date().toISOString().replace(/\.[0-9]{3}Z$/, 'Z'),
        'x-acs-signature-nonce': randomBytes(16).toString('hex'),
        'x-acs-version': '2017-05-25',
      };
      const canonicalHeaders = (Object.keys(headers) as (keyof typeof headers)[]).sort();
      const signedHeaders = canonicalHeaders.join(';');
      const canonicalRequest = [
        'POST', '/', query,
        ...canonicalHeaders.map(key => `${key}:${headers[key]}`), '',
        signedHeaders, headers['x-acs-content-sha256'],
      ].join('\n');
      const signature = createHmac('sha256', accessKeySecret)
        .update(`${ALGORITHM}\n${sha256(canonicalRequest)}`).digest('hex');
      const authorization = `${ALGORITHM} Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;

      const response = await this.send(`https://${HOST}/?${query}`, {
        method: 'POST',
        headers: { ...headers, authorization },
        redirect: 'error',
        signal,
      });
      if (await accepted(response) && !signal.aborted) return;
    } catch {
      // Network errors and provider replies may contain sensitive request details.
    }
    throw unavailable();
  }
}
