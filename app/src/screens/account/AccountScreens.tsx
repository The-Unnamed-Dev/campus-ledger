import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Image, Text, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import { launchImageLibrary } from 'react-native-image-picker';
import {
  Button,
  Feedback,
  Field,
  Page,
  Panel,
  ui,
} from '../../components/AccountUI';
import { useSession } from '../../auth/context';
import { phoneAuthEnabled } from '../../auth/phoneAuth';
import { ApiError } from '../../api/client';
import { FormOperation, passwordError, requestId } from '../../auth/operations';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { useAction } from '../auth/useAction';
import { changePassword } from '../../auth/passwordChange';
import { useClearOnBlur } from '../../auth/useClearOnBlur';
import {
  clearPickerImages,
  clearPrivateImages,
} from '../../auth/privateImages';

interface Profile {
  userId: string;
  account: string;
  nickname?: string | null;
  school: string | null;
  grade: string | null;
  version: number;
  avatarUrl: string | null;
}
type Props<T extends keyof RootStackParamList> = NativeStackScreenProps<
  RootStackParamList,
  T
>;
function useProfile() {
  const { manager } = useSession();
  const [profile, setProfile] = useState<Profile>();
  const [revision, setRevision] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const action = useAction();
  const run = action.run;
  const load = useCallback(async () => {
    const scope = manager.scope();
    const data = await scope.client
      .get<Profile>('/users/me', {
        signal: scope.signal,
      })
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
    useCallback(() => {
      run(async () => {
        await load();
      });
    }, [load, run]),
  );
  const onWriteError = (error: unknown): never => {
    if (error instanceof ApiError && error.status === 409) {
      setLoadFailed(true);
    }
    throw error;
  };
  return { profile, load, action, revision, loadFailed, onWriteError };
}
function Avatar({ profile, revision }: { profile: Profile; revision: number }) {
  const { manager } = useSession();
  const [failed, setFailed] = useState(false);
  const [uri, setUri] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const path = profile.avatarUrl;
  const valid = path && /^\/users\/me\/avatar(?:\/[a-f0-9]{32})?$/.test(path);
  useEffect(() => {
    setFailed(false);
    setUri(undefined);
    if (!valid) {
      return;
    }
    let live = true;
    const controller = new AbortController();
    const scope = manager.scope();
    const abort = () => controller.abort();
    scope.signal.addEventListener('abort', abort);
    // 受保护 URL 不交给 Fresco；HTTP 禁止缓存，解码数据仅保留至组件卸载。
    scope.client
      .getImage(path!, {
        signal: controller.signal,
      })
      .then(async blob => {
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
        if (live && scope.current()) {
          setUri(data);
        }
      })
      .catch(() => {
        if (live) {
          setFailed(true);
        }
      });
    return () => {
      live = false;
      controller.abort();
      scope.signal.removeEventListener('abort', abort);
    };
  }, [manager, path, valid, revision, attempt]);
  return (
    <View>
      {uri && !failed ? (
        <Image
          accessibilityLabel="我的头像"
          accessibilityHint="当前账户保存的头像"
          accessibilityIgnoresInvertColors
          source={{
            uri,
          }}
          style={ui.avatar}
          onError={() => setFailed(true)}
        />
      ) : (
        <View style={[ui.avatar, ui.avatarEmpty]}>
          <Text style={ui.avatarText}>
            {profile.account.slice(0, 1).toUpperCase()}
          </Text>
        </View>
      )}
      {failed ? (
        <>
          <Text style={ui.caption}>头像暂时无法读取</Text>
          <Button
            title="重试头像"
            secondary
            onPress={() => setAttempt(value => value + 1)}
          />
        </>
      ) : null}
    </View>
  );
}
export function AccountScreen({ navigation }: Props<'Account'>) {
  const { manager, state } = useSession();
  const { profile, load, action, revision, loadFailed } = useProfile();
  const phoneMode = phoneAuthEnabled();
  const receipt = profile && manager.changeReceipt(profile.account);
  return (
    <Page title="我的账户">
      <Panel>
        {profile ? (
          <>
            <Avatar profile={profile} revision={revision} />
            <Text accessibilityRole="header" style={ui.heading}>
              {profile.nickname?.trim() || profile.account}
            </Text>
            <Text style={ui.caption}>学校：{profile.school || '待完善'}</Text>
            <Text style={ui.caption}>年级：{profile.grade || '待完善'}</Text>
            <Button
              title="编辑个人资料"
              onPress={() => navigation.navigate('Profile')}
            />
            {phoneMode ? (
              <Button title="手机号与安全" secondary onPress={() => navigation.navigate('PhoneSecurity')} />
            ) : (
              <Button
                title="修改密码"
                secondary
                onPress={() =>
                  navigation.navigate('ChangePassword', {
                    account: profile.account,
                  })
                }
              />
            )}
          </>
        ) : (
          <Feedback
            text={action.busy ? '正在读取个人资料…' : '尚未读取个人资料'}
          />
        )}
        <Feedback text={action.message || state.notice} error={action.failed} />
        {loadFailed ? (
          <Button
            title="重试"
            secondary
            busy={action.busy}
            onPress={() =>
              action.run(async () => {
                await load();
              })
            }
          />
        ) : null}
        {receipt ? (
          <>
            <Feedback text="上次修改密码的结果尚未确认。当前可以登录，你可以继续查询原操作结果。" />
            <Button
              title="查询上次改密结果"
              secondary
              busy={action.busy}
              onPress={() =>
                action.run(async () => {
                  const scope = manager.scope();
                  await scope.client.get(
                    `/auth/password/change-receipts/${receipt}`,
                    { signal: scope.signal },
                  );
                  if (!scope.current()) {
                    return;
                  }
                  await manager.clearChange(profile!.account);
                  return '上次密码修改已确认成功';
                })
              }
            />
            <Button
              title="结束原操作确认"
              secondary
              disabled={action.busy}
              onPress={() =>
                Alert.alert(
                  '结束原操作确认',
                  '原操作结果仍可能未知。结束确认后，可由你重新发起一次修改密码；这不会自动重试原操作。',
                  [
                    { text: '继续确认', style: 'cancel' },
                    {
                      text: '结束确认',
                      onPress: () =>
                        action.run(async () => {
                          await manager.clearChange(profile!.account);
                          return '已结束原操作确认';
                        }),
                    },
                  ],
                )
              }
            />
          </>
        ) : null}
      </Panel>
      <Button
        title="退出登录"
        secondary
        disabled={action.busy}
        onPress={() =>
          Alert.alert(
            '退出登录',
            '退出本机账户，并请求撤销当前设备的服务端会话。',
            [
              { text: '取消', style: 'cancel' },
              {
                text: '退出登录',
                style: 'destructive',
                onPress: () => manager.logout(),
              },
            ],
          )
        }
      />
    </Page>
  );
}
export function ProfileScreen() {
  const { manager } = useSession();
  const { profile, load, action, revision, loadFailed, onWriteError } =
    useProfile();
  const [school, setSchool] = useState('');
  const [grade, setGrade] = useState('');
  const dirty = useRef(false);
  const live = useRef(true);
  const lifetime = useRef(0);
  useFocusEffect(
    useCallback(() => {
      live.current = true;
      lifetime.current++;
      return () => {
        live.current = false;
        lifetime.current++;
      };
    }, []),
  );
  const [selected, setSelected] = useState<{
    blob: Blob;
    mime: string;
    id: string;
  }>();
  const save = useRef(new FormOperation()).current;
  const upload = useRef(new FormOperation()).current;
  useClearOnBlur(() => {
    setSelected(undefined);
    upload.clear();
    save.clear();
    dirty.current = false;
    clearPrivateImages().catch(() => manager.blockForImageCleanup());
  });
  useEffect(() => {
    if (profile && !dirty.current) {
      setSchool(profile.school ?? '');
      setGrade(profile.grade ?? '');
    }
  }, [profile]);
  return (
    <Page title="个人资料">
      <Panel>
        {profile ? (
          <>
            <Avatar profile={profile} revision={revision} />
            <Button
              title="从相册选择头像"
              secondary
              busy={action.busy}
              onPress={() =>
                action.run(async () => {
                  const started = lifetime.current;
                  await clearPickerImages();
                  try {
                    const result = await launchImageLibrary({
                      mediaType: 'photo',
                      selectionLimit: 1,
                      maxWidth: 1024,
                      maxHeight: 1024,
                      quality: 0.8,
                    });
                    if (
                      result.didCancel ||
                      !live.current ||
                      started !== lifetime.current
                    ) {
                      return;
                    }
                    const asset = result.assets?.[0];
                    if (
                      asset?.fileSize !== undefined &&
                      (!Number.isFinite(asset.fileSize) ||
                        asset.fileSize <= 0 ||
                        asset.fileSize > 2097152)
                    ) {
                      throw new Error('图片须小于 2 MiB，请选择较小的图片');
                    }
                    if (
                      result.errorCode ||
                      !asset?.uri ||
                      !['image/png', 'image/jpeg'].includes(asset.type ?? '') ||
                      !/^(?:file|content):\/\//.test(asset.uri)
                    ) {
                      throw new Error('无法读取图片，请选择 PNG 或 JPEG 图片');
                    }
                    const response = await fetch(asset.uri);
                    const blob = await response.blob();
                    if (!blob.size || blob.size > 2097152) {
                      throw new Error('图片须小于 2 MiB，请选择较小的图片');
                    }
                    if (!live.current || started !== lifetime.current) {
                      return;
                    }
                    setSelected({ blob, mime: asset.type!, id: requestId() });
                    upload.clear();
                    return '图片已选择，点击上传头像后保存';
                  } finally {
                    // Blob 已独立持有上传内容；成功、失败、取消和迟到返回均删除原生副本。
                    await clearPickerImages();
                  }
                })
              }
            />
            {selected ? (
              <Button
                title="上传头像"
                busy={action.busy}
                onPress={() =>
                  action.run(async () => {
                    const scope = manager.scope();
                    const key = upload.for({
                      version: profile.version,
                      id: selected.id,
                      mime: selected.mime,
                    });
                    await scope.client
                      .putImage('/users/me/avatar', selected.blob, {
                        signal: scope.signal,
                        headers: {
                          'Content-Type': selected.mime,
                          'Idempotency-Key': key,
                          'X-Profile-Version': String(profile.version),
                        },
                      })
                      .catch(onWriteError);
                    if (!scope.current()) {
                      return;
                    }
                    setSelected(undefined);
                    upload.clear();
                    await load();
                    return '头像已保存';
                  })
                }
              />
            ) : null}
            <Field
              label="学校"
              value={school}
              onChangeText={value => {
                dirty.current = true;
                setSchool(value);
              }}
              editable={!action.busy}
              autoCapitalize="sentences"
            />
            <Field
              label="年级"
              value={grade}
              onChangeText={value => {
                dirty.current = true;
                setGrade(value);
              }}
              editable={!action.busy}
            />
            <Button
              title="保存资料"
              busy={action.busy}
              onPress={() =>
                action.run(async () => {
                  if (
                    Array.from(school).length > 100 ||
                    Array.from(grade).length > 32 ||
                    /[\p{Cc}\p{Cs}]/u.test(school + grade)
                  ) {
                    throw new Error(
                      '学校最多 100 个字符，年级最多 32 个字符，请勿输入控制字符',
                    );
                  }
                  const scope = manager.scope();
                  const body = {
                    version: profile.version,
                    school: school.trim() || null,
                    grade: grade.trim() || null,
                  };
                  await scope.client
                    .patch('/users/me', body, {
                      signal: scope.signal,
                      headers: { 'Idempotency-Key': save.for(body) },
                    })
                    .catch(onWriteError);
                  if (!scope.current()) {
                    return;
                  }
                  save.clear();
                  dirty.current = false;
                  await load();
                  return '个人资料已保存';
                })
              }
            />
          </>
        ) : (
          <Feedback
            text={
              action.busy ? '正在读取个人资料…' : '个人资料暂时不可用，请重试'
            }
          />
        )}
        <Feedback text={action.message} error={action.failed} />
        {loadFailed ? (
          <Button
            title={profile ? '更新资料' : '重试'}
            secondary
            busy={action.busy}
            onPress={() =>
              action.run(async () => {
                await load();
              })
            }
          />
        ) : null}
      </Panel>
    </Page>
  );
}
export function ChangePasswordScreen({ route }: Props<'ChangePassword'>) {
  const { manager } = useSession();
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const operation = useRef(new FormOperation()).current;
  const action = useAction();
  useClearOnBlur(() => {
    setOldPassword('');
    setNewPassword('');
    setConfirmation('');
    operation.clear();
  });
  return (
    <Page title="修改密码">
      <Panel>
        <Field
          label="旧密码"
          value={oldPassword}
          onChangeText={setOldPassword}
          secret
          autoComplete="current-password"
          editable={!action.busy}
        />
        <Field
          label="新密码"
          value={newPassword}
          onChangeText={setNewPassword}
          secret
          autoComplete="new-password"
          editable={!action.busy}
        />
        <Field
          label="确认新密码"
          value={confirmation}
          onChangeText={setConfirmation}
          secret
          autoComplete="new-password"
          editable={!action.busy}
        />
        <Feedback text={action.message} error={action.failed} />
        <Button
          title="确认修改密码"
          busy={action.busy}
          onPress={() =>
            action.run(async () => {
              const problem =
                passwordError(oldPassword) ||
                passwordError(newPassword) ||
                (newPassword !== confirmation
                  ? '两次新密码输入不一致'
                  : undefined);
              if (problem) {
                throw new Error(problem);
              }
              const body = { oldPassword, newPassword };
              await changePassword(
                manager,
                route.params.account,
                body,
                operation.for(body),
              );
              setOldPassword('');
              setNewPassword('');
              setConfirmation('');
              operation.clear();
            })
          }
        />
      </Panel>
    </Page>
  );
}
