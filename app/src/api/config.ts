// API 地址由构建配置注入：Metro 启动时读取 .env，Babel 构建期内联 process.env.API_BASE_URL。
// 缺省值仅服务骨架开发阶段：Android 模拟器通过 10.0.2.2 访问宿主机。
export const DEFAULT_API_BASE_URL = 'http://10.0.2.2:8080';

// 注入值在打包时已固化为字符串字面量；测试可传参覆盖。
export function getInjectedBaseUrl(): string | undefined {
  return process.env.API_BASE_URL;
}

export function isProductionEnv(): boolean {
  return process.env.NODE_ENV === 'production';
}

function isIpv4(host: string): boolean {
  const octets = host.split('.');
  return (
    octets.length === 4 &&
    octets.every(
      octet => /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255,
    )
  );
}

function isValidHost(host: string): boolean {
  if (!host.startsWith('[')) {
    if (/^[0-9]+(?:\.[0-9]+){3}$/.test(host)) {
      return isIpv4(host);
    }
    return (
      host.length <= 253 &&
      host
        .split('.')
        .every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    );
  }
  // RN URL 不验证 IPv6 字面量；展开规则也必须在这里检查。
  let address = host.slice(1, -1);
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    if (lastColon < 0 || !isIpv4(address.slice(lastColon + 1))) {
      return false;
    }
    address = address.slice(0, lastColon + 1) + '0:0';
  }
  const halves = address.split('::');
  const groups = halves.flatMap(half => (half === '' ? [] : half.split(':')));
  return (
    halves.length <= 2 &&
    groups.every(group => /^[0-9a-f]{1,4}$/i.test(group)) &&
    (halves.length === 2 ? groups.length < 8 : groups.length === 8)
  );
}

export function resolveApiBaseUrl(
  url?: string,
  production = isProductionEnv(),
): string {
  const raw = url ?? DEFAULT_API_BASE_URL;
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error('API_BASE_URL 非法，必须以 http(s):// 开头');
  }
  // RN 的 URL 实现比浏览器宽松，因此先校验原始 authority，避免空主机、
  // 空白、凭据、非法端口或查询/片段被当成 API 前缀。
  const match = raw.match(/^https?:\/\/([^/?#]+)(\/[^?#]*)?$/i);
  const authority = match?.[1].match(
    /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/i,
  );
  const host = authority?.[1];
  const port = authority?.[2];
  if (
    /[\s\\]/.test(raw) ||
    !host ||
    !isValidHost(host) ||
    (port !== undefined && (Number(port) < 1 || Number(port) > 65535))
  ) {
    throw new Error('API_BASE_URL 非法，必须包含有效主机和端口');
  }
  try {
    if (
      !new URL(raw.replace(/^https?/i, scheme => scheme.toLowerCase())).hostname
    ) {
      throw new Error('missing host');
    }
  } catch {
    throw new Error('API_BASE_URL 非法，必须包含有效主机和端口');
  }
  if (production && raw.toLowerCase().startsWith('http://')) {
    throw new Error('生产环境禁止明文 HTTP 的 API 地址');
  }
  return raw.replace(/\/+$/, '');
}

export const API_BASE_URL = resolveApiBaseUrl(getInjectedBaseUrl());
