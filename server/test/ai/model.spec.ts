
import { describe, expect, it, jest } from '@jest/globals';
import { conversationCursorOf, operationCursorOf, parseConversationOpen, parseQuestion } from '../../src/ai/ai-conversation-input.js';
import { AI_ENDPOINT, AiModelClient, serializeModelRequest } from '../../src/ai/ai-model-client.js';
import { AI_MODEL, AI_PROVIDER, ManagedAiModelCredentials, currentCredentialVersion } from '../../src/ai/ai-model-credentials.js';
import { AiCredentialCrypto, credentialFingerprint } from '../../src/ai/ai-credential-crypto.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';

const credential = { provider: AI_PROVIDER, model: AI_MODEL, slot: 1, key: 'fixture-key-for-ai-test', version: 'v1:1' } as const;
const ledger = {
  ledger: { currency: 'CNY' as const, businessDate: '2026-11-26', years: [2026], dateRange: null,
    currentMonthBudget: null, currentMonthBudgetRemaining: null, monthlyExpenseTotals: {}, entries: [] },
  conversation: { question: '本月花了多少', history: [{ question: '说说预算', answer: '月预算未设置' }] },
};
const text = (answer: string) => ({ type: 'message', role: 'assistant',
  content: [{ type: 'output_text', text: answer }] });

function mockClient(response: () => Promise<Response>) {
  const send = jest.fn<typeof fetch>().mockImplementation(response);
  const client = new AiModelClient(send);
  const cancellation = new AbortController();
  return { send, cancellation, run: () => client.start(credential, serializeModelRequest(ledger), 30_000, cancellation.signal).response };
}

describe('小禾请求参数', () => {
  it('规范化问题和合法业务日期，分页游标有严格边界', () => {
    expect(parseQuestion({ question: '  e\u0301  ', dateRange: { startOn: '2024-02-29', endOn: '2024-03-01' } }))
      .toEqual({ question: 'é', dateRange: { startOn: '2024-02-29', endOn: '2024-03-01' } });
    expect(conversationCursorOf({ before: 'a'.repeat(32) })).toBe('a'.repeat(32));
    expect(operationCursorOf({ before: '7' })).toBe(7);
    for (const query of [{ before: '0' }, { before: ['1', '2'] }, { before: '4294967296' }, { token: 'x' }]) {
      expect(() => operationCursorOf(query)).toThrow('小禾问答请求参数无效');
    }
  });

  it.each([
    {},
    { question: '  ' },
    { question: '\ud800' },
    { question: 'API Key sk-fixture-model-key-not-a-real-credential' },
    { question: '账'.repeat(4001) },
    { question: '问答', userId: '伪造' },
    { question: '问答', dateRange: { startOn: '2026-02-29', endOn: '2026-03-01' } },
    { question: '问答', dateRange: { startOn: '2026-03-01', endOn: '2026-02-28' } },
  ])('拒绝非法输入并提示问答参数错误 %#', body => {
    expect(() => parseQuestion(body)).toThrow('小禾问答请求参数无效');
  });

  it('会话创建的请求体和前台版本无效时提示问答参数错误', () => {
    expect(() => parseConversationOpen({})).toThrow('小禾问答请求参数无效');
    expect(() => parseConversationOpen({ foregroundRevision: 'invalid' })).toThrow('小禾问答请求参数无效');
  });
});

describe('同济 AGI Responses', () => {
  it.each(['incomplete', 'in_progress', 'failed', null])('外层completed不能覆盖内部助手状态%s（JSON与SSE）', async status => {
    const body = { model: AI_MODEL, status: 'completed', output: [{ ...text('不完整答案'), status }],
      usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0 } };
    for (const streaming of [false, true]) {
      const client = new AiModelClient(async () => streaming
        ? new Response(`data: ${JSON.stringify({ type: 'response.completed', response: body })}\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } }) : Response.json(body));
      const result = await client.start(credential, serializeModelRequest(ledger, streaming), 1000,
        new AbortController().signal, streaming ? async () => {} : undefined).response;
      expect(result).toEqual({ kind: 'failure', reason: 'invalid_answer',
        usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 0 } });
    }
  });
  it('流式正文早于终态发布，始终在终态计量', async () => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { upstream = controller; } });
    const client = new AiModelClient(async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    const encoder = new TextEncoder();
    const send = (event: object) => upstream.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\r\n\r\n`));
    let first!: () => void;
    const arrived = new Promise<void>(resolve => { first = resolve; });
    const visible: string[] = [];
    let finished = false;
    const run = client.start(credential, serializeModelRequest(ledger, true), 10_000, new AbortController().signal, async delta => {
      visible.push(delta);
      first();
    }).response.then(result => { finished = true; return result; });
    send({ type: 'response.created', response: { model: AI_MODEL } });
    send({ type: 'response.output_item.added', item: { id: 'item', type: 'message', role: 'assistant' } });
    send({ type: 'response.output_text.delta', item_id: 'item', delta: '本月' });
    await arrived;
    expect(visible).toEqual(['本月']);
    expect(finished).toBe(false);
    send({ type: 'response.output_text.delta', item_id: 'item', delta: '18 元。' });
    send({ type: 'response.completed', response: { model: AI_MODEL, status: 'completed', output: [text('本月18 元。')],
      usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 10 } } });
    upstream.close();
    await expect(run).resolves.toEqual({ kind: 'answer', text: '本月18 元。',
      usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10 } });
    expect(visible.join('')).toBe('本月18 元。');
  });

  it('凭据横跨几个流式片段时不向客户端泄漏', async () => {
    const events = [
      { type: 'response.created', response: { model: AI_MODEL } },
      { type: 'response.output_item.added', item: { id: 'item', type: 'message', role: 'assistant' } },
      { type: 'response.output_text.delta', item_id: 'item', delta: '内容 ' + credential.key.slice(0, 7) },
      { type: 'response.output_text.delta', item_id: 'item', delta: credential.key.slice(7) + '。' },
      { type: 'response.completed', response: { model: AI_MODEL, status: 'completed', output: [text(credential.key)] } },
    ];
    const wire = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
    const client = new AiModelClient(async () => new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } }));
    const publish = jest.fn<(delta: string) => Promise<void>>().mockResolvedValue(undefined);
    const result = await client.start(credential, serializeModelRequest(ledger, true), 10_000, new AbortController().signal, publish).response;
    expect(result).toMatchObject({ kind: 'failure', reason: 'invalid_answer' });
    expect(publish.mock.calls).toEqual([['内容 ']]);
  });

  it.each([
    { delta: '已生成 USD', body: [], expected: '已生成 USD' },
    { delta: '上游片段', body: [text('终态正文')], expected: '终态正文' },
    { delta: ' ', body: [], expected: undefined },
  ])('输出上限时优先使用终态正文，并保留可验证的流式正文 %#', async ({ delta, body, expected }) => {
    const events = [
      { type: 'response.created', response: { model: AI_MODEL } },
      { type: 'response.output_item.added', item: { id: 'item', type: 'message', role: 'assistant' } },
      { type: 'response.output_text.delta', item_id: 'item', delta },
      { type: 'response.incomplete', response: {
        model: AI_MODEL, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: body,
        usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 4096 },
      } },
    ];
    const wire = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
    const client = new AiModelClient(async () => new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } }));
    const publish = jest.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const result = await client.start(credential, serializeModelRequest(ledger, true), 10_000, new AbortController().signal, publish).response;
    expect(result).toEqual({ kind: 'incomplete', text: expected, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 4096 } });
  });

  it('一次非流式 HTTPS 请求，保留必要上下文，解析答案和真实用量', async () => {
    const { run, send } = mockClient(async () => Response.json({
      model: AI_MODEL, status: 'completed', output: [{ type: 'reasoning' }, text('  本月18.00元。 ')],
      usage: { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 21 },
    }));
    await expect(run()).resolves.toEqual({
      kind: 'answer', text: '本月18.00元。', usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 21 },
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe(AI_ENDPOINT);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${credential.key}` } });
    const payload = JSON.parse(String(init?.body)) as { model: string; input: Array<{ content: Array<{ text: string }> }> };
    expect(payload).toMatchObject({ model: AI_MODEL, stream: false, store: false,
      reasoning: { effort: 'none' }, max_output_tokens: 4096 });
    expect(JSON.parse(payload.input[0]?.content[0]?.text ?? 'null')).toEqual(ledger);
  });

  it.each([
    [401, {}, 'credentials_rejected'],
    [403, {}, 'credentials_rejected'],
    [429, {}, 'provider_limit'],
    [400, { error: { code: 'context_length_exceeded' } }, 'input_too_large'],
    [413, {}, 'input_too_large'],
    [400, { error: { message: 'should never be surfaced' } }, 'provider_rejected'],
    [500, {}, 'outcome_unknown'],
    [408, {}, 'outcome_unknown'],
    [302, {}, 'outcome_unknown'],
    [200, { status: 'queued' }, 'outcome_unknown'],
    [200, { status: 'incomplete' }, 'invalid_answer'],
    [200, { model: AI_MODEL, status: 'completed', output: [text('   ')] }, 'invalid_answer'],
    [200, { model: AI_MODEL, status: 'completed', output: [{ type: 'function_call' }] }, 'invalid_answer'],
    [200, { model: 'unapproved-model', status: 'completed', output: [text('答案')] }, 'invalid_answer'],
  ] as const)('HTTP %i 映射失败类别且不重试 %#', async (status, body, reason) => {
    const { run, send } = mockClient(async () => Response.json(body, { status }));
    await expect(run()).resolves.toMatchObject({ kind: 'failure', reason });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    () => new Response('{'),
    () => new Response(new Uint8Array([0xff, 0xfe])),
    () => new Response('x'.repeat(256 * 1024 + 1)),
  ])('无法核对的响应及响应超限按未知处理 %#', async response => {
    const { run } = mockClient(async () => response());
    await expect(run()).resolves.toMatchObject({ kind: 'failure', reason: 'outcome_unknown' });
  });

  it('上游拒绝时仍保留用量，回显凭据的答案不能发布', async () => {
    const reported = { input_tokens: 58, output_tokens: 0 };
    const limited = mockClient(async () => Response.json({ usage: reported }, { status: 429 }));
    await expect(limited.run()).resolves.toMatchObject({ reason: 'provider_limit', usage: { inputTokens: 58, outputTokens: 0 } });
    const reflected = mockClient(async () => Response.json({
      model: AI_MODEL, status: 'completed', output: [text(credential.key)], usage: reported,
    }));
    await expect(reflected.run()).resolves.toEqual({
      kind: 'failure', reason: 'invalid_answer', usage: { inputTokens: 58, outputTokens: 0 },
    });
  });

  it('只保留各自合法的已报告计数', async () => {
    const { run } = mockClient(async () => Response.json({
      model: AI_MODEL, status: 'completed', output: [text('答案')], usage: { input_tokens: 8, output_tokens: -1 },
    }));
    await expect(run()).resolves.toMatchObject({
      kind: 'answer', usage: { inputTokens: 8, outputTokens: undefined, invalid: true },
    });
  });

  it('保留未完成调用的缓存和包含推理的输出，拒绝自相矛盾的用量', async () => {
    const usage = { input_tokens: 1872, input_tokens_details: { cached_tokens: 1536 },
      output_tokens: 64, output_tokens_details: { reasoning_tokens: 64 }, total_tokens: 1936 };
    const failed = mockClient(async () => Response.json({ status: 'incomplete', usage }));
    await expect(failed.run()).resolves.toMatchObject({
      reason: 'invalid_answer', usage: { inputTokens: 1872, cachedInputTokens: 1536, outputTokens: 64 },
    });
    const contradictory = mockClient(async () => Response.json({
      model: AI_MODEL, status: 'completed', output: [text('答案')],
      usage: { ...usage, input_tokens_details: { cached_tokens: 1873 }, total_tokens: 1 },
    }));
    await expect(contradictory.run()).resolves.toMatchObject({
      kind: 'answer', usage: { inputTokens: 1872, outputTokens: 64, invalid: true },
    });
  });

  it.each([1500, -1, 0.5, '1'])('推理用量 %s 无效时保留有效答案并标记异常用量', async reasoning => {
    const { run } = mockClient(async () => Response.json({
      model: AI_MODEL, status: 'completed', output: [text('答案')],
      usage: {
        input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1,
        output_tokens_details: { reasoning_tokens: reasoning }, total_tokens: 11,
      },
    }));
    await expect(run()).resolves.toEqual({
      kind: 'answer', text: '答案', usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 1, invalid: true },
    });
  });

  it.each([
    ['unapproved-model', 'completed'],
    ['unapproved-model', 'incomplete'],
    [undefined, 'completed'],
  ])('报告模型 %s 无法核对时，保留计数并标记异常用量 (%s)', async (model, status) => {
    const { run } = mockClient(async () => Response.json({
      model, status, output: [text('答案')],
      usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, total_tokens: 11 },
    }));
    await expect(run()).resolves.toEqual({
      kind: 'failure', reason: 'invalid_answer', usage: {
        inputTokens: 10, cachedInputTokens: 0, outputTokens: 1, invalid: true,
      },
    });
  });

  it('原操作剩余时限先到时中止响应流读取', async () => {
    const send = jest.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      const signal = options?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{'));
          signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      });
      return new Response(body);
    });
    const client = new AiModelClient(send);
    const attempt = client.start(credential, serializeModelRequest(ledger), 15, new AbortController().signal);
    await expect(attempt.response).resolves.toMatchObject({ kind: 'failure', reason: 'outcome_unknown' });
    expect(send.mock.calls[0]?.[1]?.signal?.reason).toHaveProperty('name', 'TimeoutError');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('取消在途传输，网络结果保持未知且只发送一次', async () => {
    const { run, send, cancellation } = mockClient(async () => new Response());
    send.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('transport lost')), { once: true });
    }));
    const pending = run();
    cancellation.abort();
    await expect(pending).resolves.toMatchObject({ kind: 'failure', reason: 'outcome_unknown' });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('服务端唯一托管凭据配置', () => {
  const env = {
    NODE_ENV: 'test', AI_MODEL_ENABLED: 'true', AI_MODEL_ACTIVE_SLOT: '1', AI_MODEL_CONFIG_VERSION: 'fixture',
    AI_MODEL_DEFAULT_KEY_1: 'fixture-valid-slot-one',
    AI_MODEL_DEFAULT_KEY_2: 'fixture-valid-slot-two',
    AI_MODEL_DEFAULT_KEY_3: 'fixture-valid-slot-three',
  };

  it('每次读取托管配置，原快照不变，旧环境槽位不再影响选择，空池不兜底', async () => {
    const sourceEnv = { ...env, AI_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url') };
    const original = Object.fromEntries(Object.keys(sourceEnv).map(key => [key, process.env[key]]));
    try {
      Object.assign(process.env, sourceEnv);
      const crypto = new AiCredentialCrypto();
      let rows = [1, 2, 3, 4, 5].map(slot => ({ slot, version: currentCredentialVersion(1, slot),
        ciphertext: crypto.seal(`fixture-managed-key-${slot}`, 'test'), fingerprint: credentialFingerprint(`fixture-managed-key-${slot}`) }));
      rows.push({ slot: 6, version: 'pool-1:6', ciphertext: 'must-not-decrypt', fingerprint: 'unused' });
      const read = jest.fn<() => Promise<typeof rows>>().mockImplementation(async () => rows);
      const execute = jest.fn<() => Promise<number>>().mockResolvedValue(1);
      const tx = { $executeRaw: execute, aiManagedCredential: { findMany: read } } as unknown as Prisma.TransactionClient;
      const source = new ManagedAiModelCredentials({} as PrismaService, crypto);
      const [first] = await source.candidates(tx);
      expect(first?.version).toBe('huawei-maas:pool-1:1');
      expect((await source.candidates(tx)).map(key => key.slot)).toEqual([1, 2, 3, 4, 5]);
      process.env.AI_MODEL_ACTIVE_SLOT = '2';
      rows = rows.slice(1);
      expect(await source.candidates(tx)).toMatchObject([{ key: 'fixture-managed-key-2' }, {}, {}, {}]);
      process.env.AI_MODEL_ACTIVE_SLOT = '3';
      expect(first?.key).toBe('fixture-managed-key-1');
      process.env.AI_MODEL_ACTIVE_SLOT = '4';
      expect((await source.candidates(tx)).map(key => key.slot)).toEqual([2, 3, 4, 5]);
      delete process.env.AI_MODEL_ACTIVE_SLOT;
      process.env.AI_MODEL_DEFAULT_KEY_3 = env.AI_MODEL_DEFAULT_KEY_1;
      expect((await source.candidates(tx)).map(key => key.slot)).toEqual([2, 3, 4, 5]);
      rows = [];
      expect(await source.candidates(tx)).toEqual([]);
      Object.assign(process.env, env, { AI_MODEL_ENABLED: 'false' });
      expect(await source.candidates(tx)).toEqual([]);
      expect(execute).toHaveBeenCalled();
      Object.assign(process.env, env, { NODE_ENV: 'invalid' });
      expect(await source.candidates(tx)).toEqual([]);
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
