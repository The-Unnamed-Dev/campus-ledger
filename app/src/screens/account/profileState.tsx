import { useCallback, useEffect, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import lin from '../../assets/lin.jpg';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import { Button, ui } from '../../components/AccountUI';
import type { ScheduleFocusRefresh } from '../../navigation/afterTabPaint';
import { useAction } from '../auth/useAction';
import { useHomeAppearance } from '../../theme/homeAppearance';
import { lightHomeColors } from '../../theme/homeColors';
import { colors, radius } from '../../theme/tokens';

export interface HomeProfile {
  userId: string;
  account: string;
  nickname: string | null;
  school: string | null;
  grade: string | null;
  version: number;
  avatarUrl: string | null;
}

export function useHomeProfile(scheduleRefresh: ScheduleFocusRefresh) {
  const { manager } = useSession();
  const [profile, setProfile] = useState<HomeProfile>();
  const [revision, setRevision] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const action = useAction();
  const run = action.run;
  const load = useCallback(async () => {
    const scope = manager.scope();
    const data = await scope.client
      .get<HomeProfile>('/users/me', { signal: scope.signal })
      .catch(error => {
        if (scope.current()) {
          setLoadFailed(true);
        }
        throw error;
      });
    if (scope.current()) {
      setProfile(data);
      setRevision(value => value + 1);
      setLoadFailed(false);
      return data;
    }
  }, [manager]);
  useFocusEffect(
    useCallback(() => scheduleRefresh(() => {
      run(async () => {
        await load();
      });
    }), [load, run, scheduleRefresh]),
  );
  return { profile, load, action, revision, loadFailed };
}

export function isProfileVersionConflict(error: unknown) {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    error.code === 'HTTP_ERROR'
  );
}

export function isIdempotencyConflict(error: unknown) {
  return (
    error instanceof ApiError &&
    (error.code === 'IDEMPOTENCY_CONFLICT' ||
      error.code === 'REQUEST_IN_PROGRESS')
  );
}

const avatarCache = new Map<string, { url: string; data: string }>();

export function clearAvatarCache() {
  avatarCache.clear();
}

// 头像以禁止缓存的认证请求读入内存；无头像时用原型的默认头像。
export function HomeAvatar({
  profile,
  revision,
  previewUri,
  size = 52,
  onRetry,
}: {
  profile: HomeProfile;
  revision: number;
  previewUri?: string;
  size?: number;
  onRetry?: () => void;
}) {
  const { manager } = useSession();
  const { appearance } = useHomeAppearance();
  const light = appearance === 'light';
  const path = profile.avatarUrl;
  const valid = path && /^\/users\/me\/avatar(?:\/[a-f0-9]{32})?$/.test(path);
  const cached = path ? avatarCache.get(profile.userId) : undefined;
  const [failed, setFailed] = useState(false);
  const [uri, setUri] = useState<string | undefined>(
    cached && cached.url === path ? cached.data : undefined,
  );
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(!!valid);
  useEffect(() => {
    setFailed(false);
    setLoading(!!valid);
    if (!valid) {
      setUri(undefined);
      return;
    }
    const hit = avatarCache.get(profile.userId);
    if (hit && hit.url === path) {
      setUri(hit.data);
      setLoading(false);
      return;
    }
    setUri(undefined);
    let live = true;
    const controller = new AbortController();
    const scope = manager.scope();
    const abort = () => controller.abort();
    scope.signal.addEventListener('abort', abort);
    scope.client
      .getImage(path!, { signal: controller.signal })
      .then(async blob => {
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
        if (live && scope.current()) {
          avatarCache.set(profile.userId, { url: path!, data });
          setUri(data);
          setLoading(false);
        }
      })
      .catch(() => {
        if (live) {
          setFailed(true);
          setLoading(false);
        }
      });
    return () => {
      live = false;
      controller.abort();
      scope.signal.removeEventListener('abort', abort);
    };
  }, [manager, path, valid, revision, attempt, profile.userId]);
  const style = [
    ui.avatar,
    { width: size, height: size, borderRadius: radius.round, borderWidth: 0 },
    light && styles.lightAvatar,
  ];
  return (
    <View>
      {previewUri || (uri && !failed) ? (
        <Image
          accessibilityLabel="我的头像"
          accessibilityHint="当前账户保存的头像"
          accessibilityIgnoresInvertColors
          source={{ uri: previewUri || uri }}
          style={style}
          onError={() => setFailed(true)}
        />
      ) : failed ? (
        <Image
          accessibilityIgnoresInvertColors
          accessibilityLabel="默认头像"
          accessibilityHint="当前账户的默认头像"
          source={lin}
          style={style}
        />
      ) : loading ? (
        <View
          accessibilityLabel="头像加载中"
          accessibilityHint="正在读取已保存的头像"
          style={style}
        />
      ) : (
        <Image
          accessibilityIgnoresInvertColors
          accessibilityLabel="默认头像"
          accessibilityHint="当前账户的默认头像"
          source={lin}
          style={style}
        />
      )}
      {failed && !previewUri ? (
        <>
          <Text style={[styles.caption, light && styles.lightCaption]}>头像暂时无法读取</Text>
          <Button
            title="重试头像"
            secondary
            colorScheme={appearance}
            onPress={() => {
              if (onRetry) {
                onRetry();
              } else {
                setAttempt(value => value + 1);
              }
            }}
          />
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  caption: { color: colors.textSecondary, fontSize: 12 },
  lightCaption: { color: lightHomeColors.textSecondary },
  lightAvatar: { backgroundColor: lightHomeColors.surfaceMuted },
});
