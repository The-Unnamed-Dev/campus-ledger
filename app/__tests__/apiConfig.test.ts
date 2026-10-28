import { DEFAULT_API_BASE_URL, resolveApiBaseUrl } from '../src/api/config';

describe('resolveApiBaseUrl', () => {
  test('缺省时使用骨架开发默认地址', () => {
    expect(resolveApiBaseUrl(undefined, false)).toBe(DEFAULT_API_BASE_URL);
  });
  test('接受合法 http/https 地址并去掉尾部斜杠', () => {
    expect(resolveApiBaseUrl('https://api.example.com/', true)).toBe('https://api.example.com');
    expect(resolveApiBaseUrl('http://10.0.2.2:8080', false)).toBe('http://10.0.2.2:8080');
  });
  test('拒绝非 http(s) 开头的地址', () => {
    expect(() => resolveApiBaseUrl('api.example.com', false)).toThrow('http(s)://');
    expect(() => resolveApiBaseUrl('ftp://api.example.com', false)).toThrow('http(s)://');
    expect(() => resolveApiBaseUrl('', false)).toThrow('http(s)://');
  });
  test('生产环境拒绝明文 HTTP', () => {
    expect(() => resolveApiBaseUrl('http://api.example.com', true)).toThrow('明文 HTTP');
  });
  test('生产环境允许 HTTPS', () => {
    expect(resolveApiBaseUrl('https://api.example.com', true)).toBe('https://api.example.com');
  });
  test('开发环境允许明文 HTTP（模拟器联调用）', () => {
    expect(resolveApiBaseUrl('http://10.0.2.2:8080', false)).toBe('http://10.0.2.2:8080');
  });
});
