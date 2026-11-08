export interface ResetSecret {
  challengeId: string;
  secret: string;
}
export const resetLinkUrl: string | undefined = process.env.AUTH_RESET_LINK_URL;

// 精确匹配配置的 HTTPS 主机和路径；不接受 userinfo、端口、查询及额外片段。
export function parseResetLink(
  link: string,
  allowed = resetLinkUrl,
): ResetSecret | undefined {
  if (
    !allowed ||
    !/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\/[A-Za-z0-9/_-]+$/.test(
      allowed,
    )
  ) {
    return;
  }
  if (!link.startsWith(`${allowed}#`)) {
    return;
  }
  const match = link
    .slice(allowed.length)
    .match(/^#challenge=([a-f0-9]{32})&secret=([A-Za-z0-9_-]{43})$/);
  return match ? { challengeId: match[1], secret: match[2] } : undefined;
}
