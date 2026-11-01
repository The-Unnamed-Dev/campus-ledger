import { spawnSync } from 'node:child_process';

// cmd.exe parses batch files before gradlew forwards argv to Java. Escape the
// command separately, then quote each argument for those two parsing steps.
const cmdMetacharacters = /([()\][%!^"`<>&|;, *?])/g;

function cmdArgument(value) {
  const escaped = String(value)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/g, '$1$1');
  return `"${escaped}"`.replace(cmdMetacharacters, '^$1');
}

export function runGradle(wrapper, args, options = {}) {
  if (process.platform !== 'win32') {
    return spawnSync(wrapper, args, { encoding: 'utf8', ...options, shell: false });
  }
  const line = [wrapper.replace(cmdMetacharacters, '^$1'),
    ...args.map((arg) => cmdArgument(arg).replace(cmdMetacharacters, '^$1'))].join(' ');
  return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', `"${line}"`], {
    encoding: 'utf8',
    ...options,
    shell: false,
    windowsVerbatimArguments: true,
  });
}
