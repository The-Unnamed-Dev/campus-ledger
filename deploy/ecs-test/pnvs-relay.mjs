import http from 'node:http';
import { lookup } from 'node:dns/promises';
import { connect } from 'node:net';

/**
 * 阿里云号码认证服务（PNVS）的受限 HTTPS 中转。
 *
 * API 单元以 `IPAddressDeny=any` / `IPAddressAllow=localhost` 运行，自身无法出网；
 * 它通过 `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY=http://127.0.0.1:<port>` 把请求交给本中转。
 * 中转只放行 `RELAY_ALLOWED_HOSTS` 列出的上游（默认仅 `dypnsapi.aliyuncs.com`），
 * 并且只接受 443 端口、拒绝解析到内网/保留地址的结果，因此即使 API 侧配置被改坏，
 * 也无法借它访问任意主机。新增上游（如 `agi.tongji.edu.cn`）必须显式写入该变量。
 *
 * 生产与测试各起一个实例，端口通过 PNVS_RELAY_PORT 区分（生产 18081，测试 18082）。
 */
const DEFAULT_PROVIDER = 'dypnsapi.aliyuncs.com';
// 放行清单只从环境变量读取，默认仍是短信单上游；新增上游必须显式配置，
// 避免改了脚本就顺手扩大了 API 单元的出网面。
const providers = new Set((process.env.RELAY_ALLOWED_HOSTS ?? DEFAULT_PROVIDER)
  .split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
const port = Number(process.env.PNVS_RELAY_PORT ?? 18081);
// 按主机指定上游代理：`host=127.0.0.1:port`，逗号分隔。未列出的主机仍直连。
// 用于来源 IP 未进白名单、但存在另一条可达出路的场景；只影响列出的主机。
const upstreams = new Map((process.env.RELAY_UPSTREAM_MAP ?? '').split(',')
  .map((entry) => entry.trim()).filter(Boolean)
  .map((entry) => {
    const index = entry.indexOf('=');
    return [entry.slice(0, index).toLowerCase(), entry.slice(index + 1)];
  })
  .filter(([host, proxy]) => host && proxy));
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
  const [host, targetPort] = String(request.url).toLowerCase().split(':');
  if (!providers.has(host) || targetPort !== '443' || active >= 16) {
    client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  active += 1;
  let target;
  client.setTimeout(10_000, () => client.destroy());
  client.on('error', () => client.destroy());
  client.on('close', () => { active -= 1; target?.destroy(); });

  /** 经上游代理建隧道：先读它的 CONNECT 应答，200 之后才开始转发字节。 */
  const viaUpstream = (proxy) => new Promise((resolve, reject) => {
    const [proxyHost, proxyPort] = proxy.split(':');
    const socket = connect({ host: proxyHost, port: Number(proxyPort) });
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on('error', reject);
    socket.on('close', () => client.destroy());
    socket.on('connect', () => socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`));
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) { if (buffer.length > 2048) { socket.destroy(); reject(new Error('bad upstream')); } return; }
      socket.off('data', onData);
      if (!/^HTTP\/1\.[01] 200/.test(buffer)) { socket.destroy(); reject(new Error('upstream refused')); return; }
      resolve(socket);
    };
    socket.on('data', onData);
  });

  try {
    const proxy = upstreams.get(host);
    if (proxy) {
      target = await viaUpstream(proxy);
      if (client.destroyed) throw new Error('unavailable');
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) target.write(head);
      target.pipe(client);
      client.pipe(target);
      return;
    }
    const { address } = await lookup(host, { family: 4 });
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
