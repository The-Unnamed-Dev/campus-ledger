import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

/**
 * 剥离全部 `location ... { ... }` 子块，确保只校验顶层 `server {}` 块自身声明的指令，
 * 不会被子块中的同类指令穿透误通过。
 */
function stripLocationBlocks(conf) {
  let out = '';
  let i = 0;
  const locPattern = /location\s+[^{]+\{/g;
  while (i < conf.length) {
    locPattern.lastIndex = i;
    const match = locPattern.exec(conf);
    if (!match) {
      out += conf.slice(i);
      break;
    }
    out += conf.slice(i, match.index);
    let depth = 0;
    const openBrace = conf.indexOf('{', match.index);
    let end = conf.length;
    for (let j = openBrace; j < conf.length; j += 1) {
      if (conf[j] === '{') depth += 1;
      else if (conf[j] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }
    i = end;
  }
  return out;
}

function stripComments(conf) {
  return conf
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, ''))
    .join('\n');
}

function assertSecurityHeaders(block, contextName, expectedCspMode) {
  assert.match(block, /add_header\s+X-Request-Id\s+\$request_id\s+always\s*;/,
    `${contextName} 必须显式设置 add_header X-Request-Id $request_id always;`);
  assert.match(block, /add_header\s+Strict-Transport-Security\s+"max-age=31536000"\s+always\s*;/,
    `${contextName} 必须显式设置 HSTS (max-age=31536000) always;`);

  const cspMatch = /add_header\s+Content-Security-Policy\s+"([^"]+)"\s+always\s*;/.exec(block);
  assert.ok(cspMatch, `${contextName} 必须显式设置带 always 的 Content-Security-Policy`);
  const directives = cspMatch[1].split(';').map((d) => d.trim().replace(/\s+/g, ' ')).filter(Boolean);
  assert.ok(directives.includes("frame-ancestors 'none'"), `${contextName} 的 CSP 必须包含 frame-ancestors 'none'`);
  if (expectedCspMode === 'spa') {
    assert.ok(directives.includes("default-src 'self'"), `${contextName} 的 SPA CSP 必须包含 default-src 'self'`);
    const scriptDirectives = directives.filter((d) => d === 'script-src' || d.startsWith('script-src '));
    assert.deepEqual(scriptDirectives, ["script-src 'self'"], `${contextName} 的 script-src 必须严格限定为 'self'`);
    assert.ok(directives.includes("style-src 'self' 'unsafe-inline'"), `${contextName} 需兼容 Ant Design 6 CSS-in-JS`);
    assert.ok(directives.includes("object-src 'none'"), `${contextName} 的 CSP 必须包含 object-src 'none'`);
    assert.ok(directives.includes("base-uri 'self'"), `${contextName} 的 CSP 必须包含 base-uri 'self'`);
    assert.ok(directives.includes("form-action 'self'"), `${contextName} 的 CSP 必须包含 form-action 'self'`);
    assert.ok(!cspMatch[1].includes("'unsafe-eval'"), `${contextName} 的 CSP 不得包含 'unsafe-eval'`);
  } else {
    assert.ok(directives.includes("default-src 'none'"), `${contextName} 的 API/资源 CSP 必须为 default-src 'none'`);
  }
}

test('Nginx 访问日志只记录请求号与排障指标，不记录 URL、来源或其他用户输入', () => {
  const absPath = resolve(root, 'deploy/nginx-log-format.conf.example');
  assert.ok(existsSync(absPath), '缺少 deploy/nginx-log-format.conf.example');
  const conf = stripComments(readFileSync(absPath, 'utf8'));
  assert.match(conf, /log_format\s+campus_ledger_main\b/, '缺少 campus_ledger_main 日志格式定义');
  assert.match(conf, /request_id=\$request_id/, '日志格式必须包含 request_id=$request_id');
  const fields = [...conf.matchAll(/\$\{?(\w+)/g)].map(([, name]) => name);
  assert.deepEqual(new Set(fields), new Set([
    'time_local', 'request_method', 'status', 'body_bytes_sent', 'request_id',
    'request_time', 'upstream_connect_time', 'upstream_response_time',
  ]));
});

test('deploy/phone-auth-legacy-gate.conf.example 保留 Cache-Control 的同时不丢失安全追踪响应头', () => {
  const absPath = resolve(root, 'deploy/phone-auth-legacy-gate.conf.example');
  assert.ok(existsSync(absPath), '缺少 deploy/phone-auth-legacy-gate.conf.example');
  const conf = stripComments(readFileSync(absPath, 'utf8'));
  assert.match(conf, /add_header\s+Cache-Control\s+"no-store"\s+always\s*;/);
  assertSecurityHeaders(conf, 'deploy/phone-auth-legacy-gate.conf.example', 'api');
  assert.match(conf, /return\s+503\s+'[^']*PHONE_AUTH_UPGRADE_REQUIRED/, '旧写入口按 Spec 02 返回 503 和升级提示');
});

for (const tpl of NGINX_TEMPLATES) {
  test(`${tpl.file} 满足 HTTP/2、静态资源 gzip、分层缓存、404 与安全追踪响应头`, () => {
    const absPath = resolve(root, tpl.file);
    assert.ok(existsSync(absPath), `模板缺失：${tpl.file}`);
    const raw = readFileSync(absPath, 'utf8');
    const conf = stripComments(raw);
    const serverTopLevel = stripLocationBlocks(conf);

    // 1. HTTP/2 监听写法必须兼容 Ubuntu 24.04 自带的 nginx 1.24.0，不能使用 1.25.1+ 的 http2 on;
    assert.match(serverTopLevel, tpl.listenPattern, `${tpl.file} 必须配置匹配的 ssl http2 listen 指令`);
    assert.doesNotMatch(conf, /\bhttp2\s+on\s*;/, `${tpl.file} 不得使用 nginx 1.25.1+ 才支持的 http2 on;`);

    // 2. 请求追踪、X-Powered-By 隐藏、HSTS 与默认 CSP（必须真正位于顶层 server 块，不可被子块穿透）
    assert.match(serverTopLevel, /access_log\s+\/var\/log\/nginx\/access\.log\s+campus_ledger_main\s*;/,
      `${tpl.file} 必须使用带 request_id 的 campus_ledger_main 访问日志格式`);
    assert.match(serverTopLevel, /proxy_hide_header\s+X-Powered-By\s*;/, `${tpl.file} 必须隐藏上游 X-Powered-By`);
    assert.match(serverTopLevel, /proxy_hide_header\s+X-Request-Id\s*;/, `${tpl.file} 必须隐藏上游 X-Request-Id 防止双头`);
    assertSecurityHeaders(serverTopLevel, `${tpl.file} server 顶层块`, 'api');

    // 3. gzip 压缩配置：覆盖 JS/CSS/JSON/SVG，不重复写 text/html，也不开启 gzip_proxied 影响 SSE
    assert.match(serverTopLevel, /\bgzip\s+on\s*;/, `${tpl.file} 必须启用 gzip on`);
    assert.match(serverTopLevel, /\bgzip_vary\s+on\s*;/, `${tpl.file} 必须启用 gzip_vary on`);

    const minLenMatch = /\bgzip_min_length\s+(\d+)\s*;/.exec(serverTopLevel);
    assert.ok(minLenMatch, `${tpl.file} 必须设置 gzip_min_length`);
    const minLen = Number(minLenMatch[1]);
    assert.ok(minLen > 0 && minLen <= 512,
      `${tpl.file} 的 gzip_min_length=${minLen} 过大，会导致约 636B 的 index.html 无法压缩`);

    const compLevelMatch = /\bgzip_comp_level\s+(\d+)\s*;/.exec(serverTopLevel);
    assert.ok(compLevelMatch, `${tpl.file} 必须设置 gzip_comp_level`);
    const compLevel = Number(compLevelMatch[1]);
    assert.ok(compLevel >= 1 && compLevel <= 9, `${tpl.file} 的 gzip_comp_level 超出范围：${compLevel}`);

    const gzipTypesMatch = /\bgzip_types\s+([^;]+);/.exec(serverTopLevel);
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

    // 4. 根重定向 /admin-console -> /admin-console/（不得有局部 add_header 屏蔽 server 级安全头）
    const redirBlock = extractLocationBlock(conf, '= /admin-console');
    assert.match(redirBlock, /return\s+301\s+\/admin-console\/\s*;/,
      `${tpl.file} 缺少 /admin-console 到 /admin-console/ 的 301 重定向`);
    assert.doesNotMatch(redirBlock, /\badd_header\b/,
      `${tpl.file} 的 location = /admin-console 不应声明局部 add_header 以免覆盖 server 级安全头`);

    // 5. /admin-console/assets/ 缺失返回 404，命中返回长缓存（不加 always），且复写安全追踪响应头
    const assetsBlock = extractLocationBlock(conf, '^~ /admin-console/assets/');
    assert.ok(assetsBlock.includes(`alias ${tpl.distRoot}assets/;`),
      `${tpl.file} 的 /admin-console/assets/ 必须使用尾随斜杠 alias ${tpl.distRoot}assets/;`);
    assert.match(assetsBlock, /try_files\s+\$uri\s+=404\s*;/,
      `${tpl.file} 的 /admin-console/assets/ 必须使用 try_files $uri =404;`);
    assert.doesNotMatch(assetsBlock, /index\.html/,
      `${tpl.file} 的 /admin-console/assets/ 不得回退到 index.html`);
    assert.match(assetsBlock, /add_header\s+Cache-Control\s+"public,\s*max-age=31536000,\s*immutable"\s*;/,
      `${tpl.file} 的 /admin-console/assets/ 必须设置长缓存且不得附带 always`);
    assertSecurityHeaders(assetsBlock, `${tpl.file} /admin-console/assets/`, 'api');

    // 6. /admin-console/ 入口与 SPA 路由回退返回 no-store，并设置兼容 Ant Design 的同源 CSP
    const spaBlock = extractLocationBlock(conf, '/admin-console/');
    assert.ok(spaBlock.includes(`alias ${tpl.distRoot};`),
      `${tpl.file} 的 /admin-console/ 必须使用尾随斜杠 alias ${tpl.distRoot};`);
    assert.match(spaBlock, /try_files\s+\$uri\s+\$uri\/\s+\/admin-console\/index\.html\s*;/,
      `${tpl.file} 的 /admin-console/ 必须支持 SPA 回退到 /admin-console/index.html`);
    assert.match(spaBlock, /add_header\s+Cache-Control\s+"no-store"\s+always\s*;/,
      `${tpl.file} 的 /admin-console/ 必须设置 Cache-Control "no-store" always;`);
    assertSecurityHeaders(spaBlock, `${tpl.file} /admin-console/`, 'spa');

    // 7. 后端 API 反代保持完整并透传 X-Request-Id（不得声明 add_header 屏蔽 server 级安全头）
    const rootBlock = extractLocationBlock(conf, '/');
    assert.match(rootBlock, /proxy_pass\s+http:\/\/127\.0\.0\.1:8080\s*;/,
      `${tpl.file} 的 location / 必须保留 proxy_pass http://127.0.0.1:8080;`);
    assert.match(rootBlock, /proxy_set_header\s+X-Request-Id\s+\$request_id\s*;/,
      `${tpl.file} 的 location / 必须向上游透传 X-Request-Id $request_id`);
    assert.doesNotMatch(rootBlock, /\badd_header\b/,
      `${tpl.file} 的 location / 不应声明局部 add_header 以免覆盖 server 级安全头`);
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

test('deploy/ecs-test/check-security-headers.sh 使用 LF 行尾且覆盖 J-09/O-03/O-04 全部验收点', () => {
  const absPath = resolve(root, 'deploy/ecs-test/check-security-headers.sh');
  assert.ok(existsSync(absPath), '缺少 deploy/ecs-test/check-security-headers.sh');
  const buf = readFileSync(absPath);
  assert.equal(buf.includes(Buffer.from('\r\n')), false, 'check-security-headers.sh 不得包含 CRLF 行尾');
  assert.equal(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'check-security-headers.sh 不得包含 UTF-8 BOM');

  const text = buf.toString('utf8');
  assert.match(text, /^#!\/usr\/bin\/env bash\nset -euo pipefail/, '脚本头部规范缺失');
  for (const needle of ['x-powered-by', 'x-request-id', 'strict-transport-security', 'content-security-policy', '/admin-console/', '/admin-console', '/admin/users', '/healthz']) {
    assert.ok(text.includes(needle), `安全头验收脚本缺少对 ${needle} 的检查`);
  }
});

test('安全头巡检要求 8 个端点的 Nginx 请求号格式正确、互不重复', () => {
  const bash = process.platform === 'win32'
    ? resolve(spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim(), '../../../bin/bash.exe')
    : 'bash';
  // 在当前 shell 内替代 curl，真实执行巡检的响应解析、资产发现和跨请求检查。
  const fixture = String.raw`
    curl() {
      if [[ $1 == --help ]]; then echo --http2; return; fi
      local headers output url code=200 n csp="default-src 'none'; frame-ancestors 'none'"
      while (( $# )); do
        case "$1" in
          -D) headers=$2; shift ;;
          -o) output=$2; shift ;;
          https://*) url=$1 ;;
        esac
        shift
      done
      case "$url" in
        */healthz) n=1 ;;
        */readyz) n=2 ;;
        */admin) n=3; code=302 ;;
        */admin-console) n=4; code=301 ;;
        */admin-console/) n=5; csp="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'" ;;
        */assets/app.js) n=6 ;;
        */assets/nope-12345.js) n=7; code=404 ;;
        */admin/users) n=8; code=401; if [[ $CASE == duplicate ]]; then n=1; fi ;;
        *) return 2 ;;
      esac
      local id
      printf -v id '%032x' "$n"
      if [[ $CASE == malformed ]]; then id=invalid-id; fi
      printf 'HTTP/2 %s\r\nX-Request-Id: %s\r\nStrict-Transport-Security: max-age=31536000\r\nContent-Security-Policy: %s\r\n\r\n' "$code" "$id" "$csp" > "$headers"
      printf '<script src="./assets/app.js"></script>\n' > "$output"
      printf '%s 2' "$code"
    }
    source deploy/ecs-test/check-security-headers.sh https://review.invalid
  `;
  const run = (scenario) => spawnSync(bash, ['-c', fixture], {
    cwd: root, encoding: 'utf8', env: { ...process.env, CASE: scenario },
  });
  const ok = run('unique');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.match(/^PASS /gm)?.length, 8);
  for (const [scenario, message] of [['duplicate', /duplicate X-Request-Id/], ['malformed', /expected one 32-digit/]]) {
    const result = run(scenario);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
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
