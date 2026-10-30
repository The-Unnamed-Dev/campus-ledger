/**
 * 把异常展开成可记录的文本：自身堆栈 + cause 链上的每一层。
 *
 * 只取顶层堆栈会漏掉被包装的真实原因（Node 的 `new Error(msg, { cause })`），
 * 而真实原因往往才是带连接串/SQL 的那一层。spec_01 第 6.5 节要求
 * 验证覆盖「错误链」，所以这里显式展开。
 *
 * 本函数不做脱敏——调用方必须先过 redactSensitive 再写日志。
 */
export function describeException(exception: unknown, maxDepth = 5): string {
  const layers: string[] = [];
  let current: unknown = exception;

  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (!(current instanceof Error)) {
      break;
    }
    layers.push(current.stack ?? current.message);
    current = (current as { cause?: unknown }).cause;
  }

  if (layers.length === 0) {
    return String(exception);
  }
  return layers.join('\nCaused by: ');
}
