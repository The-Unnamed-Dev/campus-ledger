/**
 * 构建产物校验（preflight 的最后一步）。
 *
 * 为什么单独做一步：`vite build` 退出 0 只能证明「打包器没报错」，证明不了产物
 * 能被静态托管。这个脚本检查的是托管方真正依赖的东西：
 *
 * 1. dist/index.html 存在且引用了打包后的脚本（相对路径，可挂在子路径下）；
 * 2. 引用到的每个本地资源文件都真实存在（缺文件在浏览器里是白屏，不是构建错误）；
 * 3. 产物里没有开发期专属的残留（React 开发版、vite 客户端注入、sourcemap 引用）；
 * 4. 管理端不该带任何持久化令牌的痕迹（ADR-03 §2.2 第 5 条）。
 *
 * 只用 node 内置模块：CI 与本地走同一条路径，不额外引入依赖。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');

const failures = [];

function fail(message) {
  failures.push(message);
}

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out;
}

if (!existsSync(DIST)) {
  fail('dist/ 不存在：先执行 npm run build');
} else {
  const indexPath = join(DIST, 'index.html');
  if (!existsSync(indexPath)) {
    fail('dist/index.html 缺失：静态托管方以它为入口');
  } else {
    const html = readFileSync(indexPath, 'utf8');

    // 1. 入口脚本与样式必须存在且为相对引用（base: './'）。
    const isLocal = (ref) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref);
    const moduleEntries = [...html.matchAll(/<script\b([^>]*)>/gi)]
      .map(([, attributes]) => attributes)
      .filter((attributes) => /(?:^|\s)type="module"(?:\s|$)/i.test(attributes))
      .map((attributes) => /(?:^|\s)src="([^"]+)"/i.exec(attributes)?.[1])
      .filter((ref) => ref !== undefined && isLocal(ref) && /\.(?:m?js)$/i.test(ref));
    if (moduleEntries.length === 0) {
      fail('dist/index.html 缺少本地 JavaScript 模块入口：产物不完整');
    }
    const refs = [...html.matchAll(/\s(?:src|href)="([^"]+)"/gi)].map((match) => match[1]);
    const local = refs.filter(isLocal);
    for (const ref of local) {
      if (ref.startsWith('/') || isAbsolute(ref)) {
        fail(`dist/index.html 使用绝对路径引用 ${ref}：子路径部署会加载失败（base 应为 './'）`);
        continue;
      }
      const target = resolve(DIST, ref);
      const relativePath = relative(DIST, target);
      if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath) ||
          !existsSync(target) || !statSync(target).isFile()) {
        fail(`dist/index.html 引用的 ${ref} 不是 dist/ 内的文件`);
      }
    }

    // 2. 开发期残留：开发版 React 与 vite 客户端注入会让产物在浏览器里报错或变慢。
    if (html.includes('/@vite/client')) fail('dist/index.html 含 vite 开发客户端注入');
    if (/ReactDOM\.createRoot|__REACT_DEVTOOLS_GLOBAL_HOOK__/.test(html) && !/\.js/.test(html)) {
      fail('dist/index.html 疑似内联了未打包的开发代码');
    }
  }

  const files = walk(DIST);
  if (files.length === 0) fail('dist/ 为空');

  for (const file of files) {
    if (file.endsWith('.map')) {
      fail(`产物包含 sourcemap：${file.slice(DIST.length + 1)}（会泄露源码结构）`);
    }
    if (!/\.(?:js|css|html)$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    const relative = file.slice(DIST.length + 1);

    // 3. 生产产物里出现 development 版 React 是典型的 NODE_ENV 配错。
    if (/react-dom\.development|react\.development/.test(text)) {
      fail(`${relative} 引用了 React 开发版构建`);
    }
    // 4. 令牌不得持久化：出现 localStorage/sessionStorage 写入即为违反 ADR-03 §2.2。
    if (/localStorage|sessionStorage/.test(text)) {
      fail(`${relative} 使用了 localStorage/sessionStorage：令牌只能存在内存中（ADR-03 §2.2）`);
    }
    if (/sourceMappingURL=/.test(text)) {
      fail(`${relative} 含 sourceMappingURL 引用`);
    }
  }
}

if (failures.length > 0) {
  console.error('构建产物校验失败：');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log('构建产物校验通过：入口、资源引用、生产构建与令牌存储约束均满足。');
}
