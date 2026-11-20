import { jest } from '@jest/globals';
import { createHash, createHmac } from 'node:crypto';
import { PnvsDelivery, type PhoneVerificationMessage } from '../../src/auth/pnvs-delivery.js';

const credentials = { accessKeyId: 'testKeyId', accessKeySecret: 'syntheticSecret' };
const message = {
  challengeId: '9a'.repeat(16),
  phone: '+8613800000000',
  code: '012345',
  purpose: 'registration',
} satisfies PhoneVerificationMessage;
const accepted = () => Response.json({ Code: 'OK', Success: true });

function setup() {
  const transport = jest.fn<typeof fetch>().mockImplementation(async () => accepted());
  return { transport, provider: new PnvsDelivery(credentials, transport), caller: new AbortController() };
}

describe('阿里云 PNVS 投递', () => {
  it('向固定 HTTPS 入口发送已签名且数据最小化的请求', async () => {
    const { transport, provider, caller } = setup();
    const input = { ...message, account: 'synthetic_account', templateCode: 'client_template' };
    await expect(provider.deliver(input, caller.signal)).resolves.toBeUndefined();

    expect(transport).toHaveBeenCalledTimes(1);
    const [url, options] = transport.mock.calls[0]!;
    const query = `AutoRetry=0&CountryCode=86&Interval=60&OutId=${message.challengeId}&PhoneNumber=13800000000` +
      '&ReturnVerifyCode=false&SignName=%E6%81%92%E5%88%9B%E8%81%94%E4%BC%97&TemplateCode=100001' +
      '&TemplateParam=%7B%22code%22%3A%22012345%22%2C%22min%22%3A%225%22%7D&ValidTime=300';
    expect(String(url)).toBe(`https://dypnsapi.aliyuncs.com/?${query}`);
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) });
    expect(options?.body).toBeUndefined();

    const headers = new Headers(options?.headers);
    const date = headers.get('x-acs-date');
    const nonce = headers.get('x-acs-signature-nonce');
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(nonce).toMatch(/^[a-f0-9]{32}$/);
    const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const headerNames = 'host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version';
    const canonical = [
      'POST', '/', query,
      'host:dypnsapi.aliyuncs.com', 'x-acs-action:SendSmsVerifyCode',
      `x-acs-content-sha256:${emptyHash}`, `x-acs-date:${date}`,
      `x-acs-signature-nonce:${nonce}`, 'x-acs-version:2017-05-25', '',
      headerNames, emptyHash,
    ].join('\n');
    const requestHash = createHash('sha256').update(canonical).digest('hex');
    const signature = createHmac('sha256', credentials.accessKeySecret)
      .update(`ACS3-HMAC-SHA256\n${requestHash}`).digest('hex');

    expect(headers.get('host')).toBe('dypnsapi.aliyuncs.com');
    expect(headers.get('x-acs-action')).toBe('SendSmsVerifyCode');
    expect(headers.get('x-acs-version')).toBe('2017-05-25');
    expect(headers.get('x-acs-content-sha256')).toBe(emptyHash);
    expect(headers.get('authorization')).toBe(
      `ACS3-HMAC-SHA256 Credential=testKeyId,SignedHeaders=${headerNames},Signature=${signature}`,
    );
  });

  const purposes: [PhoneVerificationMessage['purpose'], string][] = [
    ['registration', '100001'], ['password-reset', '100003'], ['password-change', '100005'],
    ['binding', '100004'], ['rebind-old', '100005'], ['rebind-new', '100002'],
  ];
  it.each(purposes)('%s 使用对应的已验证模板', async (purpose, template) => {
    const { transport, provider, caller } = setup();
    await provider.deliver({ ...message, purpose }, caller.signal);
    const url = new URL(String(transport.mock.calls[0]![0]));
    expect(url.searchParams.get('TemplateCode')).toBe(template);
  });

  it.each([
    ['手机号', { phone: '13800000000' }],
    ['验证码', { code: '12345' }],
    ['数字类型验证码', { code: 123456 as unknown as string }],
    ['挑战标识', { challengeId: 'client@example.test' }],
    ['用途', { purpose: '__proto__' as PhoneVerificationMessage['purpose'] }],
  ] as const)('拒绝非法%s且不调用供应商', async (_field, overrides) => {
    const { transport, provider, caller } = setup();
    await expect(provider.deliver({ ...message, ...overrides }, caller.signal))
      .rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('测试模式拦截非指定手机号，指定手机号仍走正常渠道', async () => {
    const { transport, caller } = setup();
    const provider = new PnvsDelivery({ ...credentials, allowedTestPhone: message.phone }, transport);
    await expect(provider.deliver({ ...message, phone: '+8613900000000' }, caller.signal))
      .rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(transport).not.toHaveBeenCalled();
    await expect(provider.deliver(message, caller.signal)).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('拒绝缺失的凭据且不调用供应商', async () => {
    const { transport, caller } = setup();
    const provider = new PnvsDelivery({ ...credentials, accessKeySecret: ' ' }, transport);
    await expect(provider.deliver(message, caller.signal)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ['限额拒绝', () => Response.json({ Code: 'OUT_OF_SERVICE', Success: false, Message: 'raw diagnostic' })],
    ['缺失状态码', () => Response.json({ Success: true })],
    ['非布尔成功状态', () => Response.json({ Code: 'OK', Success: 'true' })],
    ['跳转', () => new Response(null, { status: 302, headers: { location: 'https://example.invalid/' } })],
    ['HTTP 拒绝', () => Response.json({ Code: 'OK', Success: true }, { status: 403 })],
    ['非 JSON 回复', () => new Response('raw diagnostic')],
    ['超大回复', () => Response.json({ Code: 'OK', Success: true, Message: 'X'.repeat(65_536) })],
  ] as const)('%s 统一失败且不重试', async (_label, response) => {
    const { transport, provider, caller } = setup();
    transport.mockResolvedValueOnce(response());
    const delivery = provider.deliver(message, caller.signal);
    await expect(delivery).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用', cause: undefined,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('隐藏网络异常原文且不重试', async () => {
    const { transport, provider, caller } = setup();
    transport.mockRejectedValueOnce(new Error(`raw diagnostic ${message.code} ${message.phone}`));
    const delivery = provider.deliver(message, caller.signal);
    await expect(delivery).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE', message: '服务暂时不可用', cause: undefined,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('调用方中止后拒绝迟到的供应商受理', async () => {
    const { transport, provider, caller } = setup();
    transport.mockImplementationOnce(async () => {
      caller.abort();
      return accepted();
    });
    await expect(provider.deliver(message, caller.signal)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  it('中止后的请求不调用供应商', async () => {
    const { transport, provider, caller } = setup();
    caller.abort();
    await expect(provider.deliver(message, caller.signal)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('将网络等待限制为 5 秒', async () => {
    const { transport, provider, caller } = setup();
    const deadline = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    try {
      transport.mockImplementationOnce(async () => {
        deadline.abort();
        return accepted();
      });
      await expect(provider.deliver(message, caller.signal)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(timeout).toHaveBeenCalledWith(5000);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(transport.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });
});
