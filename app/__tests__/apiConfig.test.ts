import { DEFAULT_API_BASE_URL, resolveApiBaseUrl } from '../src/api/config';
import { ApiClient } from '../src/api/client';

describe('resolveApiBaseUrl', () => {
  test('缺省时使用骨架开发默认地址', () => {
    expect(resolveApiBaseUrl(undefined, false)).toBe(DEFAULT_API_BASE_URL);
  });
  test('接受合法 http/https 地址并去掉尾部斜杠', () => {
    expect(resolveApiBaseUrl('https://api.example.com/', true)).toBe(
      'https://api.example.com',
    );
    expect(resolveApiBaseUrl('http://10.0.2.2:8080', false)).toBe(
      'http://10.0.2.2:8080',
    );
  });
  test('接受大写协议和带路径的 HTTPS 前缀', () => {
    expect(resolveApiBaseUrl('HTTPS://api.example.com/v1/', true)).toBe(
      'HTTPS://api.example.com/v1',
    );
  });
  test('拒绝非 http(s) 开头的地址', () => {
    expect(() => resolveApiBaseUrl('api.example.com', false)).toThrow(
      'http(s)://',
    );
    expect(() => resolveApiBaseUrl('ftp://api.example.com', false)).toThrow(
      'http(s)://',
    );
    expect(() => resolveApiBaseUrl('', false)).toThrow('http(s)://');
  });
  test('生产环境拒绝明文 HTTP', () => {
    expect(() => resolveApiBaseUrl('http://api.example.com', true)).toThrow(
      '明文 HTTP',
    );
  });
  test('生产环境允许 HTTPS', () => {
    expect(resolveApiBaseUrl('https://api.example.com', true)).toBe(
      'https://api.example.com',
    );
  });
  test('开发环境允许明文 HTTP（模拟器联调用）', () => {
    expect(resolveApiBaseUrl('http://10.0.2.2:8080', false)).toBe(
      'http://10.0.2.2:8080',
    );
  });
  test.each([
    'https://',
    'https:///api',
    'https://exa mple.com',
    'https://:8080',
    'https://api..example.com',
    'https://api.example.com:99999',
    'https://api.example.com:abc',
    'https://user:password@api.example.com',
    'https://api.example.com?env=test',
  ])('拒绝非法 API 前缀：%s', url => {
    expect(() => resolveApiBaseUrl(url, true)).toThrow('API_BASE_URL 非法');
  });
  test('生产构造器覆盖值同样拒绝 HTTP', () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(
        () => new ApiClient({ baseUrl: 'http://api.example.com' }),
      ).toThrow('明文 HTTP');
      expect(
        () => new ApiClient({ baseUrl: 'https://api.example.com' }),
      ).not.toThrow();
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
  test('构造器覆盖值拒绝空主机', () => {
    expect(() => new ApiClient({ baseUrl: 'https://' })).toThrow(
      'API_BASE_URL 非法',
    );
  });
  test.each([
    'https://[bad]',
    'https://[:]',
    'https://[:::1]',
    'https://[12345::1]',
    'https://999.999.999.999',
    `https://${'a'.repeat(64)}.example.com`,
  ])('RN URL 构造器宽松时仍拒绝非法主机：%s', url => {
    const urlConstructor = jest
      .spyOn(globalThis, 'URL')
      .mockImplementation(() => ({ hostname: 'unchecked' } as URL));
    try {
      expect(() => resolveApiBaseUrl(url, true)).toThrow('API_BASE_URL 非法');
    } finally {
      urlConstructor.mockRestore();
    }
  });
  test.each([
    'http://localhost:8080/api/',
    'http://[::1]:8080/api/',
    'http://[::ffff:192.0.2.1]:8080/api/',
  ])('接受本地联调主机：%s', url => {
    expect(resolveApiBaseUrl(url, false)).toBe(url.slice(0, -1));
  });
});
