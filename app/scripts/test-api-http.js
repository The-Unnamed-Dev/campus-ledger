// #21：真实 Metro 产物 + RN 的 Headers 归一化 + 本机 HTTP 接收端。
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

async function main() {
  const outputDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'campus-ledger-http-'),
  );
  let server;
  try {
    const bundlePath = path.join(outputDir, 'client.bundle');
    execFileSync(
      process.execPath,
      [
        require.resolve('@react-native-community/cli/build/bin.js'),
        'bundle',
        '--platform',
        'android',
        '--dev',
        'true',
        '--minify',
        'false',
        '--entry-file',
        'integration/api-http-entry.js',
        '--bundle-output',
        bundlePath,
        '--max-workers',
        '2',
      ],
      {
        cwd: path.resolve(__dirname, '..'),
        env: {
          ...process.env,
          NODE_ENV: 'development',
          API_BASE_URL: 'http://127.0.0.1',
        },
        stdio: 'pipe',
        timeout: 120000,
      },
    );
    const sandbox = { URL, AbortController, setTimeout, clearTimeout, console };
    sandbox.global = sandbox;
    vm.runInNewContext(fs.readFileSync(bundlePath, 'utf8'), sandbox, {
      timeout: 10000,
    });
    const { ApiClient, NativeHeaders } = sandbox.__apiHttpIntegration;
    sandbox.Headers = NativeHeaders;

    let received = 0;
    server = http.createServer(async (request, response) => {
      received++;
      const chunks = [];
      for await (const chunk of request) {
        chunks.push(chunk);
      }
      response.setHeader('Content-Type', 'application/json');
      if (request.headers['content-type'] !== 'application/json') {
        response.writeHead(400).end(
          JSON.stringify({
            error: {
              code: 'INVALID_CONTENT_TYPE',
              message: '需要单个 application/json',
            },
          }),
        );
        return;
      }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        response.end(
          JSON.stringify({
            data: {
              body,
              headers: request.headers,
              headerNames: request.rawHeaders.filter(
                (_value, index) => index % 2 === 0,
              ),
            },
          }),
        );
      } catch {
        response.writeHead(400).end(
          JSON.stringify({
            error: {
              code: 'INVALID_JSON',
              message: 'JSON 解析失败',
            },
          }),
        );
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    // 先用 RN 的 Headers 执行与设备相同的归一化，再交给 Node 的真实 fetch。
    const fetchImpl = (url, init) => {
      const headers = {};
      new NativeHeaders(init.headers).forEach((value, name) => {
        headers[name] = value;
      });
      return fetch(url, { ...init, headers });
    };
    const client = new ApiClient({
      baseUrl,
      fetchImpl,
      tokenProvider: () => 'provider-test-token',
    });
    for (const [contentType, authorization, accept] of [
      ['content-type', 'authorization', 'accept'],
      ['CONTENT-TYPE', 'AUTHORIZATION', 'ACCEPT'],
      ['CoNtEnT-TyPe', 'AuThOrIzAtIoN', 'AcCePt'],
    ]) {
      const result = await client.post(
        '/records',
        { amount: 123, note: '人工测试' },
        {
          headers: {
            [contentType]: 'application/json',
            [authorization]: 'Bearer caller-test-token',
            [accept]: 'application/problem+json',
            'X-Trace-Id': 'http-test',
          },
        },
      );
      assert.deepEqual(result.body, { amount: 123, note: '人工测试' });
      for (const [name, expected] of Object.entries({
        'content-type': 'application/json',
        authorization: 'Bearer provider-test-token',
        accept: 'application/problem+json',
        'x-trace-id': 'http-test',
      })) {
        assert.equal(result.headers[name], expected);
        assert.equal(
          result.headerNames.filter(value => value.toLowerCase() === name)
            .length,
          1,
        );
      }
    }
    const noTokenClient = new ApiClient({ baseUrl, fetchImpl });
    const manual = await noTokenClient.post(
      '/records',
      {},
      {
        headers: { authorization: 'Bearer caller-test-token' },
      },
    );
    assert.equal(manual.headers.authorization, 'Bearer caller-test-token');
    const anonymous = await noTokenClient.post('/records', {});
    assert.equal(anonymous.headers.authorization, undefined);
    assert.equal(received, 5);

    await new Promise(resolve => server.close(resolve));
    await assert.rejects(
      client.post('/records', {}),
      error => error.code === 'NETWORK_ERROR',
    );
    assert.equal(received, 5);
    console.log(
      '真实 HTTP 验证通过：5 个 JSON 请求、单值请求头、令牌优先级及真实断网分类',
    );
  } finally {
    if (server?.listening) {
      await new Promise(resolve => server.close(resolve));
    }
    assert.equal(
      path.dirname(path.resolve(outputDir)),
      path.resolve(os.tmpdir()),
    );
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
