
import { describe, expect, it, jest } from '@jest/globals';
import { HUAWEI_CHAT_ENDPOINT, createHuaweiFetch } from '../../src/ai/ai-huawei-fetch.js';
import { AI_MODEL } from '../../src/ai/ai-model-credentials.js';
import { AI_RESPONSE_BYTES, ModelResponseLimit } from '../../src/ai/ai-json.js';

const request = (stream: boolean) => JSON.stringify({
  model: AI_MODEL,
  instructions: '你是校园记账助手小禾。',
  input: [{ role: 'user', content: [{ type: 'input_text', text: '本月花了多少' }] }],
  stream, store: false, reasoning: { effort: 'none' }, max_output_tokens: 4096,
});

const usage = {
  prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
  prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 0 },
};

describe('华为云 MaaS 协议翻译', () => {
  it('把 Responses 请求转成 chat/completions，并把 JSON 响应转回', async () => {
    const send = jest.fn<typeof fetch>().mockResolvedValue(Response.json({
      model: AI_MODEL,
      choices: [{ message: { role: 'assistant', content: '本月 18 元。' }, finish_reason: 'stop' }],
      usage,
    }));
    const response = await createHuaweiFetch(send)('https://ignored', {
      method: 'POST', headers: { Authorization: 'Bearer fixture' }, body: request(false),
    });
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe(HUAWEI_CHAT_ENDPOINT);
    expect(JSON.parse(init!.body as string)).toEqual({
      model: AI_MODEL,
      messages: [{ role: 'system', content: '你是校园记账助手小禾。' }, { role: 'user', content: '本月花了多少' }],
      stream: false, max_tokens: 4096, chat_template_kwargs: { thinking: false },
    });
    await expect(response.json()).resolves.toEqual({
      model: AI_MODEL, status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '本月 18 元。' }] }],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15,
        input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 0 } },
    });
  });

  it('支持只有 input 字符串的凭据验证请求', async () => {
    const send = jest.fn<typeof fetch>().mockResolvedValue(Response.json({
      model: AI_MODEL, choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
    }));
    await createHuaweiFetch(send)('https://ignored', {
      method: 'POST', body: JSON.stringify({ model: AI_MODEL, instructions: '仅回复 OK。',
        input: '项目合成凭据验证，不含用户数据。', stream: false, store: false, max_output_tokens: 32 }),
    });
    expect(JSON.parse(send.mock.calls[0]![1]!.body as string).messages).toEqual([
      { role: 'system', content: '仅回复 OK。' },
      { role: 'user', content: '项目合成凭据验证，不含用户数据。' },
    ]);
  });

  it('把流式 chunk 转成 Responses 事件并保留用量', async () => {
    const stream = new Response([
      `data: ${JSON.stringify({ model: AI_MODEL, choices: [{ delta: { content: '本月' } }] })}\n\n`,
      `data: ${JSON.stringify({ model: AI_MODEL, choices: [{ delta: { content: ' 18 元。' } }] })}\n\n`,
      `data: ${JSON.stringify({ model: AI_MODEL, choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const send = jest.fn<typeof fetch>().mockResolvedValue(stream);
    const response = await createHuaweiFetch(send)('https://ignored', { method: 'POST', body: request(true) });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const events = (await response.text()).split('\n\n').filter(Boolean)
      .map(frame => JSON.parse(frame.replace(/^data: /, '')));
    expect(events.map(event => event.type)).toEqual([
      'response.created', 'response.output_item.added', 'response.output_text.delta',
      'response.output_text.delta', 'response.completed',
    ]);
    expect(events[2].delta).toBe('本月');
    expect(events[4].response).toMatchObject({
      model: AI_MODEL, status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '本月 18 元。' }] }],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    });
  });

  it('上游错误原样透传，由调用方映射失败类别', async () => {
    const send = jest.fn<typeof fetch>().mockResolvedValue(Response.json({
      error: { code: 'ModelArts.81004', message: 'not enabled' },
    }, { status: 403 }));
    const response = await createHuaweiFetch(send)('https://ignored', { method: 'POST', body: request(false) });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: { code: 'ModelArts.81004', message: 'not enabled' } });
  });

  it.each([false, true])('在翻译前限制原始上游响应字节数（stream=%s）', async (stream) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(AI_RESPONSE_BYTES + 1)); },
    });
    const send = jest.fn<typeof fetch>().mockResolvedValue(new Response(body, {
      headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' },
    }));
    const response = createHuaweiFetch(send)(HUAWEI_CHAT_ENDPOINT, { body: request(stream) });
    await expect(response.then(result => result.text())).rejects.toBeInstanceOf(ModelResponseLimit);
  });

  it('流中断时保留结果未知语义，即使已收到 stop', async () => {
    const stream = `data: ${JSON.stringify({ model: AI_MODEL, choices: [{ delta: { content: '本月' }, finish_reason: 'stop' }] })}\n\n`;
    const send = jest.fn<typeof fetch>().mockResolvedValue(new Response(stream, {
      headers: { 'content-type': 'text/event-stream' },
    }));
    const response = await createHuaweiFetch(send)(HUAWEI_CHAT_ENDPOINT, { body: request(true) });
    await expect(response.text()).rejects.toThrow('MaaS stream ended before completion');
  });

  it('交给调用方校验实际模型和原始用量类型', async () => {
    const send = jest.fn<typeof fetch>().mockResolvedValue(Response.json({
      choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: '5' },
    }));
    const response = await createHuaweiFetch(send)(HUAWEI_CHAT_ENDPOINT, { body: request(false) });
    await expect(response.json()).resolves.toEqual({
      status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
      usage: { input_tokens: 10, output_tokens: '5' },
    });
  });
});
