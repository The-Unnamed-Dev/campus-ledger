import { type ComponentRef, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ApiError } from '../api/client';
import { useSession } from '../auth/context';
import { Button, Feedback } from '../components/AccountUI';
import { Icon } from '../components/Icon';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import {
  type Announcement, type AnnouncementMarker, announcementCutoff, listAnnouncements, recentAnnouncements,
} from './announcementApi';

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function AnnouncementSheet({ onClose, read, onRead, returnFocus }: {
  onClose: () => void;
  read: ReadonlyMap<string, number> | undefined;
  onRead: (item: AnnouncementMarker) => void;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { appearance } = useHomeAppearance();
  const { manager } = useSession();
  const [page, setPage] = useState<{ items: Announcement[]; nextBefore: string | null }>();
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string>();
  const [failure, setFailure] = useState<{ text: string; before: string | null; retry: boolean }>();
  const request = useRef<AbortController | undefined>(undefined);
  const light = appearance === 'light';

  const load = useCallback(async (before: string | null) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailure(undefined);
    try {
      const scope = manager.scope();
      const raw = await listAnnouncements(scope.client, before, controller.signal);
      if (controller.signal.aborted || !scope.current()) return;
      const next = recentAnnouncements(raw, announcementCutoff(Date.now()));
      setPage(previous => {
        if (!before || !previous) return next;
        const known = new Set(previous.items.map(item => item.id));
        return { ...next, items: [...previous.items, ...next.items.filter(item => !known.has(item.id))] };
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      const denied = error instanceof ApiError &&
        (error.status === 401 || error.status === 403 || error.code === 'SESSION_UNCONFIRMED');
      if (denied) setPage(undefined);
      setFailure({
        text: denied ? '当前会话无法查看公告，请重新登录后再试'
          : '公告暂未同步，请检查网络后重试',
        before, retry: !denied,
      });
    } finally {
      if (request.current === controller) {
        request.current = undefined;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
  }, [manager]);

  useEffect(() => {
    load(null);
    return () => {
      request.current?.abort();
      request.current = undefined;
    };
  }, [load]);

  return (
    <Sheet visible title="公告栏" appearance="homeSettings" onClose={onClose} returnFocus={returnFocus}
      footer={<Button title="关闭公告栏" secondary colorScheme={appearance} onPress={onClose} />}>
      {loading || !read ? <Feedback colorScheme={appearance} text="正在同步公告…" /> : null}
      {failure ? <Feedback colorScheme={appearance} text={failure.text} error /> : null}
      {page && !page.items.length ? (
        <Feedback colorScheme={appearance} text="近三个月暂无公告" />
      ) : null}
      {page?.items.map(item => {
        const expanded = item.id === expandedId;
        const unread = !!read && !read.has(item.id);
        return (
          <View key={item.id} style={[styles.card, light && styles.lightCard]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={unread ? `${item.title}，未读` : item.title}
              accessibilityHint={expanded ? '收起公告正文' : '展开公告正文'}
              accessibilityState={{ expanded, disabled: !read }}
              disabled={!read}
              onPress={() => {
                setExpandedId(expanded ? undefined : item.id);
                if (!expanded) onRead(item);
              }}
              style={styles.header}
            >
              <View style={styles.heading}>
                <View style={styles.titleRow}>
                  <Text style={[styles.title, light && styles.lightTitle]}>{item.title}</Text>
                  {unread ? <View style={styles.unreadDot} importantForAccessibility="no" /> : null}
                </View>
                <Text style={[styles.date, light && styles.lightDate]}>{dateFormat.format(new Date(item.publishedAt))}</Text>
              </View>
              <Icon name={expanded ? 'up' : 'down'} size={18} color={light ? lightHomeColors.textSecondary : colors.textSecondary} />
            </Pressable>
            {expanded ? <Text selectable style={[styles.body, light && styles.lightTitle]}>{item.body}</Text> : null}
          </View>
        );
      })}
      {failure?.retry ? (
        <Button title="重试" secondary colorScheme={appearance} onPress={() => { load(failure.before); }} />
      ) : null}
      {page && !loading && !failure ? (
        <>
          {page.nextBefore ? (
            <Button title="加载更多" secondary colorScheme={appearance} onPress={() => { load(page.nextBefore); }} />
          ) : null}
          <Button title="刷新公告" secondary colorScheme={appearance} onPress={() => { load(null); }} />
        </>
      ) : null}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: darkHomeColors.surface, borderColor: darkHomeColors.border, borderWidth: 1,
    borderRadius: radius.md, padding: spacing.md, gap: spacing.sm,
  },
  lightCard: { backgroundColor: lightHomeColors.surface, borderColor: lightHomeColors.border },
  header: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  heading: { flexShrink: 1, gap: spacing.xs },
  titleRow: { flexDirection: 'row', alignItems: 'flex-start', columnGap: spacing.xs },
  title: { flexShrink: 1, color: colors.text, fontSize: typography.body, fontWeight: '700' },
  unreadDot: { width: 8, height: 8, marginTop: 2, borderRadius: radius.round, backgroundColor: colors.dangerFill },
  body: { color: colors.text, fontSize: typography.body, lineHeight: 24 },
  date: { color: colors.textSecondary, fontSize: typography.small },
  lightTitle: { color: lightHomeColors.text },
  lightDate: { color: lightHomeColors.textSecondary },
});
