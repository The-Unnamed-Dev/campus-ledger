import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const NGINX_TEMPLATES = [
  {
    file: 'deploy/ecs-prod/nginx.conf.example',
    listenPattern: /listen\s+443\s+ssl\s+http2\s+default_server\s*;/,
    distRoot: '/opt/campus-ledger-prod/current/admin/dist/',
  },
  {
    file: 'deploy/ecs-test/nginx.conf.example',
    listenPattern: /listen\s+443\s+ssl\s+http2\s+default_server\s*;/,
    distRoot: '/opt/campus-ledger-test/current/admin/dist/',
  },
  {
    file: 'deploy/ecs-test/nginx-test-8443.conf.example',
    listenPattern: /listen\s+8443\s+ssl\s+http2\s*;/,
    distRoot: '/opt/campus-ledger-test/current/admin/dist/',
  },
];

/**
 * 从 Nginx 配置文本中提取指定 `location <modifier_and_path> { ... }` 的大括号内部主体。
 */
function extractLocationBlock(conf, locationSignature) {
  const escaped = locationSignature.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const startRegex = new RegExp(`location\\s+${escaped}\\s*\\{`);
  const match = startRegex.exec(conf);
  assert.ok(match, `缺少 location ${locationSignature} 块`);

  let depth = 0;
  const openBrace = conf.indexOf('{', match.index);
  for (let i = openBrace; i < conf.length; i += 1) {
    if (conf[i] === '{') depth += 1;
    else if (conf[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return conf.slice(openBrace + 1, i);
      }
    }
  }
  assert.fail(`location ${locationSignature} 块的大括号未闭合`);
}

function stripComments(conf) {
  return conf
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, ''))
    .join('\n');
}

for (const tpl of NGINX_TEMPLATES) {
  test(`${tpl.file} 满足 HTTP/2、静态资源 gzip、分层缓存与 assets 404 策略`, () => {
    const absPath = resolve(root, tpl.file);
    assert.ok(existsSync(absPath), `模板缺失：${tpl.file}`);
    const raw = readFileSync(absPath, 'utf8');
    const conf = stripComments(raw);

    // 1. HTTP/2 监听写法必须兼容 Ubuntu 24.04 自带的 nginx 1.24.0，不能使用 1.25.1+ 的 http2 on;
    assert.match(conf, tpl.listenPattern, `${tpl.file} 必须配置匹配的 ssl http2 listen 指令`);
    assert.doesNotMatch(conf, /\bhttp2\s+on\s*;/, `${tpl.file} 不得使用 nginx 1.25.1+ 才支持的 http2 on;`);

    // 2. gzip 压缩配置：覆盖 JS/CSS/JSON/SVG，不重复写 text/html，也不开启 gzip_proxied 影响 SSE
    assert.match(conf, /\bgzip\s+on\s*;/, `${tpl.file} 必须启用 gzip on`);
    assert.match(conf, /\bgzip_vary\s+on\s*;/, `${tpl.file} 必须启用 gzip_vary on`);

    const minLenMatch = /\bgzip_min_length\s+(\d+)\s*;/.exec(conf);
    assert.ok(minLenMatch, `${tpl.file} 必须设置 gzip_min_length`);
    const minLen = Number(minLenMatch[1]);
    assert.ok(minLen > 0 && minLen <= 512,
      `${tpl.file} 的 gzip_min_length=${minLen} 过大，会导致约 636B 的 index.html 无法压缩`);

    const compLevelMatch = /\bgzip_comp_level\s+(\d+)\s*;/.exec(conf);
    assert.ok(compLevelMatch, `${tpl.file} 必须设置 gzip_comp_level`);
    const compLevel = Number(compLevelMatch[1]);
    assert.ok(compLevel >= 1 && compLevel <= 9, `${tpl.file} 的 gzip_comp_level 超出范围：${compLevel}`);

    const gzipTypesMatch = /\bgzip_types\s+([^;]+);/.exec(conf);
    assert.ok(gzipTypesMatch, `${tpl.file} 必须配置 gzip_types`);
    const types = gzipTypesMatch[1].trim().split(/\s+/);
    for (const requiredType of [
      'text/plain',
      'text/css',
      'application/javascript',
      'text/javascript',
      'application/json',
      'image/svg+xml',
    ]) {
      assert.ok(types.includes(requiredType), `${tpl.file} 的 gzip_types 缺少 ${requiredType}`);
    }
    assert.ok(!types.includes('text/html'), `${tpl.file} 的 gzip_types 不应重复包含 text/html`);
    assert.ok(!types.includes('text/event-stream'), `${tpl.file} 的 gzip_types 不得包含 text/event-stream`);
    assert.doesNotMatch(conf, /\bgzip_proxied\s+any\b/, `${tpl.file} 不得开启 gzip_proxied any，避免缓冲后端 SSE`);

    // 3. 根重定向 /admin-console -> /admin-console/
    assert.match(conf, /location\s+=\s+\/admin-console\s*\{\s*return\s+301\s+\/admin-console\/\s*;\s*\}/,
      `${tpl.file} 缺少 /admin-console 到 /admin-console/ 的 301 重定向`);

    // 4. /admin-console/assets/ 缺失返回 404，命中返回长缓存（且不加 always 避免缓存 404）
    const assetsBlock = extractLocationBlock(conf, '^~ /admin-console/assets/');
    assert.ok(assetsBlock.includes(`alias ${tpl.distRoot}assets/;`),
      `${tpl.file} 的 /admin-console/assets/ 必须使用尾随斜杠 alias ${tpl.distRoot}assets/;`);
    assert.match(assetsBlock, /try_files\s+\$uri\s+=404\s*;/,
      `${tpl.file} 的 /admin-console/assets/ 必须使用 try_files $uri =404;`);
    assert.doesNotMatch(assetsBlock, /index\.html/,
      `${tpl.file} 的 /admin-console/assets/ 不得回退到 index.html`);
    assert.match(assetsBlock, /add_header\s+Cache-Control\s+"public,\s*max-age=31536000,\s*immutable"\s*;/,
      `${tpl.file} 的 /admin-console/assets/ 必须设置长缓存且不得附带 always`);

    // 5. /admin-console/ 入口与 SPA 路由回退返回 no-store
    const spaBlock = extractLocationBlock(conf, '/admin-console/');
    assert.ok(spaBlock.includes(`alias ${tpl.distRoot};`),
      `${tpl.file} 的 /admin-console/ 必须使用尾随斜杠 alias ${tpl.distRoot};`);
    assert.match(spaBlock, /try_files\s+\$uri\s+\$uri\/\s+\/admin-console\/index\.html\s*;/,
      `${tpl.file} 的 /admin-console/ 必须支持 SPA 回退到 /admin-console/index.html`);
    assert.match(spaBlock, /add_header\s+Cache-Control\s+"no-store"\s+always\s*;/,
      `${tpl.file} 的 /admin-console/ 必须设置 Cache-Control "no-store" always;`);

    // 6. 后端 API 反代保持完整
    const rootBlock = extractLocationBlock(conf, '/');
    assert.match(rootBlock, /proxy_pass\s+http:\/\/127\.0\.0\.1:8080\s*;/,
      `${tpl.file} 的 location / 必须保留 proxy_pass http://127.0.0.1:8080;`);
  });
}

test('deploy/ecs-test/check-admin-static.sh 使用 LF 行尾且覆盖 J-01/J-02/J-03 全部验收点', () => {
  const absPath = resolve(root, 'deploy/ecs-test/check-admin-static.sh');
  assert.ok(existsSync(absPath), '缺少 deploy/ecs-test/check-admin-static.sh');
  const buf = readFileSync(absPath);
  assert.equal(buf.includes(Buffer.from('\r\n')), false, 'shell 脚本不得包含 CRLF 行尾');
  assert.equal(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'shell 脚本不得包含 UTF-8 BOM');

  const text = buf.toString('utf8');
  assert.match(text, /^#!\/usr\/bin\/env bash\nset -euo pipefail/, '脚本头部规范缺失');
  for (const needle of ['--http2', 'Accept-Encoding: gzip, br', 'no-store', 'immutable', 'nope-12345.js', '/admin-console/users']) {
    assert.ok(text.includes(needle), `验收脚本缺少对 ${needle} 的检查`);
  }
});

test('deploy/ecs-test/build-release.sh 使用 LF 行尾且注释指向 /admin-console/', () => {
  const absPath = resolve(root, 'deploy/ecs-test/build-release.sh');
  assert.ok(existsSync(absPath), '缺少 deploy/ecs-test/build-release.sh');
  const buf = readFileSync(absPath);
  assert.equal(buf.includes(Buffer.from('\r\n')), false, 'build-release.sh 不得包含 CRLF 行尾');
  const text = buf.toString('utf8');
  assert.ok(text.includes('/admin-console/'), 'build-release.sh 注释应指向 /admin-console/');
  assert.ok(!text.includes('/manage/'), 'build-release.sh 不应保留过期路径 /manage/');
});
