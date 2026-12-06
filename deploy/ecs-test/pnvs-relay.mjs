import http from 'node:http';
import { lookup } from 'node:dns/promises';
import { connect } from 'node:net';

/**
 * 阿里云号码认证服务（PNVS）的受限 HTTPS 中转。
 *
 * API 单元以 `IPAddressDeny=any` / `IPAddressAllow=localhost` 运行，自身无法出网；
 * 它通过 `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY=http://127.0.0.1:<port>` 把请求交给本中转。
 * 中转只放行唯一上游 `dypnsapi.aliyuncs.com:443`，并拒绝解析到内网/保留地址的结果，
 * 因此即使 API 侧配置被改坏，也无法借它访问任意主机。
 *
 * 生产与测试各起一个实例，端口通过 PNVS_RELAY_PORT 区分（生产 18081，测试 18082）。
 */
const provider = 'dypnsapi.aliyuncs.com';
const port = Number(process.env.PNVS_RELAY_PORT ?? 18081);
let active = 0;

function publicIpv4(ip) {
  const [first, second] = ip.split('.').map(Number);
  return first >= 1 && first < 224 && ![10, 127].includes(first) &&
    !(first === 169 && second === 254) &&
    !(first === 172 && second >= 16 && second <= 31) &&
    !(first === 192 && second === 168) &&
    !(first === 100 && second >= 64 && second <= 127);
}

const server = http.createServer((_request, response) => {
  response.writeHead(405).end();
});
server.on('connect', async (request, client, head) => {
  if (request.url !== provider + ':443' || active >= 16) {
    client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  active += 1;
  let target;
  client.setTimeout(10_000, () => client.destroy());
  client.on('error', () => client.destroy());
  client.on('close', () => { active -= 1; target?.destroy(); });
  try {
    const { address } = await lookup(provider, { family: 4 });
    if (!publicIpv4(address) || client.destroyed) throw new Error('unavailable');
    target = connect({ host: address, port: 443 });
    target.setTimeout(10_000, () => target.destroy());
    target.on('error', () => client.destroy());
    target.on('close', () => client.destroy());
    target.on('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) target.write(head);
      target.pipe(client);
      client.pipe(target);
    });
  } catch {
    client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  }
});
server.maxConnections = 32;
server.headersTimeout = 5000;
server.listen(port, '127.0.0.1');
