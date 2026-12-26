import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function selectMode(event, requested, paths) {
  if (event === 'schedule') return 'full';
  if (event === 'workflow_dispatch' && ['light', 'full'].includes(requested)) return requested;
  if (event === 'push' || event === 'pull_request') {
    const code = paths.filter((path) => !path.startsWith('docs/') && !/\.md$/i.test(path));
    if (event === 'push') return code.length ? 'full' : 'skip';
    // 纯前端 PR 不启动 MySQL。根目录共享配置和新增模块默认纳入检查。
    return code.some((path) => !/^(app|admin)\//.test(path)) ? 'light' : 'skip';
  }
  throw new Error('未知的数据库验证请求');
}

export function serviceImage(image) {
  if (!/^mysql:\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error('mysql-image.json 必须固定 MySQL 版本及不可变摘要');
  }
  return image;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_EVENT_NAME: event, BASE_SHA: base, REQUESTED_MODE: requested } = process.env;
  let paths = [];
  let mode;
  if (event === 'push' && /^0{40}$/.test(base)) {
    mode = 'full'; // 首次推送没有可比较的基线。
  } else {
    if (event === 'pull_request' || event === 'push') {
      if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('缺少有效的基线提交');
      // PR 的 HEAD 是测试合并提交。禁用重命名检测，移出 server/ 时仍能看到原路径。
      paths = execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\0').filter(Boolean);
    }
    mode = selectMode(event, requested, paths);
  }
  const lock = JSON.parse(readFileSync(new URL('../server/scripts/db/mysql-image.json', import.meta.url), 'utf8'));
  console.log('image=' + serviceImage(lock.image));
  console.log('mode=' + mode);
}
