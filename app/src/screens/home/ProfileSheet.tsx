import { ComponentRef, RefObject, useEffect, useRef, useState } from 'react';
import { Text, View, StyleSheet, Pressable } from 'react-native';
import { launchImageLibrary } from 'react-native-image-picker';
import { ApiError } from '../../api/client';
import { Button, Feedback, Field } from '../../components/AccountUI';
import { Sheet } from '../../components/Sheet';
import { EMPTY, LogoutConfirm } from '../../components/HomeParts';
import { useSession } from '../../auth/context';
import { FormOperation, requestId } from '../../auth/operations';
import {
  clearPickerImages,
  clearPrivateImages,
} from '../../auth/privateImages';
import { errorMessage } from '../auth/useAction';
import {
  HomeAvatar,
  HomeProfile,
  isIdempotencyConflict,
  isProfileVersionConflict,
} from '../account/profileState';
import { colors, typography } from '../../theme/tokens';

const MAX_IMAGE = 2097152;

type Selected = { blob: Blob; mime: string; id: string };

function isExplicitRejection(cause: unknown) {
  return (
    cause instanceof ApiError &&
    cause.code !== 'ABORTED' &&
    (cause.status === 400 || cause.code === 'AUTHENTICATION_FAILED')
  );
}

function isUnknownResult(cause: unknown) {
  return cause instanceof ApiError && !isExplicitRejection(cause);
}

function saveFailure(cause: unknown) {
  if (cause instanceof ApiError && cause.code === 'AUTHENTICATION_FAILED') {
    return '登录状态已失效，请重新登录';
  }
  return isUnknownResult(cause)
    ? '保存结果尚未确认，请保持表单内容与原请求身份重试'
    : errorMessage(cause);
}

export function ProfileSheet({
  visible,
  onClose,
  onSaved,
  onLogout,
  profile,
  revision,
  load,
  returnFocus,
}: {
  visible: boolean;
  onClose: () => void;
  onSaved: (message: string) => void;
  onLogout: () => void;
  profile: HomeProfile;
  revision: number;
  load: () => Promise<HomeProfile | undefined>;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { manager } = useSession();
  const [nickname, setNickname] = useState(profile.nickname ?? '');
  const [school, setSchool] = useState(profile.school ?? '');
  const [grade, setGrade] = useState(profile.grade ?? '');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [selected, setSelected] = useState<Selected>();
  const [preview, setPreview] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [retryVersion, setRetryVersion] = useState<number>();
  const [conflict, setConflict] = useState<HomeProfile | null>(null);
  const live = useRef(true);
  const chosen = useRef(false);
  const choosingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const saveKey = useRef(new FormOperation()).current;
  const uploadKey = useRef(new FormOperation()).current;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      abortRef.current?.abort();
      if (chosen.current) {
        clearPrivateImages().catch(() => manager.blockForImageCleanup());
      }
    };
  }, [manager]);

  const readAsDataUrl = (blob: Blob) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });

  const chooseAvatar = async () => {
    if (busy || choosingRef.current) {
      return;
    }
    choosingRef.current = true;
    setChoosing(true);
    try {
      await clearPickerImages().catch(() => undefined);
      const result = await launchImageLibrary({
        mediaType: 'photo',
        selectionLimit: 1,
        maxWidth: 1024,
        maxHeight: 1024,
        quality: 0.8,
      });
      if (result.didCancel || !live.current) {
        return;
      }
      const asset = result.assets?.[0];
      if (
        result.errorCode ||
        !asset?.uri ||
        !['image/png', 'image/jpeg'].includes(asset.type ?? '') ||
        !/^(?:file|content):\/\//.test(asset.uri)
      ) {
        throw new Error('无法读取图片，请选择 PNG 或 JPEG 图片');
      }
      if (
        asset.fileSize !== undefined &&
        (!Number.isFinite(asset.fileSize) ||
          asset.fileSize <= 0 ||
          asset.fileSize > MAX_IMAGE)
      ) {
        throw new Error('图片须小于 2 MiB，请选择较小的图片');
      }
      const response = await fetch(asset.uri);
      const blob = await response.blob();
      if (!blob.size || blob.size > MAX_IMAGE) {
        throw new Error('图片须小于 2 MiB，请选择较小的图片');
      }
      const dataUrl = await readAsDataUrl(blob);
      if (!live.current) {
        return;
      }
      chosen.current = true;
      setSelected({ blob, mime: asset.type!, id: requestId() });
      setPreview(dataUrl);
      setRetryVersion(undefined);
      setError(
        retryVersion !== undefined
          ? '已更换图片，原头像请求结果未知；请重新保存后按服务端状态核对'
          : '',
      );
    } catch (cause) {
      if (live.current) {
        const message =
          cause instanceof Error ? cause.message : '图片无法读取，请更换图片';
        setError(previous =>
          retryVersion !== undefined && previous ? previous : message,
        );
      }
    } finally {
      choosingRef.current = false;
      if (live.current) {
        setChoosing(false);
      }
      await clearPickerImages().catch(() => undefined);
    }
  };

  const uploadAvatar = async (
    version: number,
    item: Selected,
    signal: AbortSignal,
  ) => {
    const scope = manager.scope();
    const result = await scope.client.putImage<{ saved: boolean }>(
      '/users/me/avatar',
      item.blob,
      {
        signal,
        headers: {
          'Content-Type': item.mime,
          'Idempotency-Key': uploadKey.for({
            version,
            id: item.id,
            mime: item.mime,
          }),
          'X-Profile-Version': String(version),
        },
      },
    );
    if (result?.saved !== true) {
      throw new ApiError('UNKNOWN_RESULT', '头像保存结果尚未确认', 200);
    }
  };

  const save = async () => {
    if (busy || choosingRef.current) {
      return;
    }
    const nick = nickname.trim();
    if (!nick) {
      setError('请填写昵称');
      return;
    }
    if (Array.from(nick).length > 20 || /[\p{Cc}\p{Cs}]/u.test(nick)) {
      setError('昵称需为 1～20 个有效字符');
      return;
    }
    if (
      Array.from(school).length > 100 ||
      Array.from(grade).length > 32 ||
      /[\p{Cc}\p{Cs}]/u.test(school + grade)
    ) {
      setError('学校最多 100 个字符，年级最多 32 个字符，请勿输入控制字符');
      return;
    }
    setError('');
    setNotice('');
    setConflict(null);
    setBusy(true);
    let scope: ReturnType<typeof manager.scope> | undefined;
    let onSessionAbort: (() => void) | undefined;
    try {
      scope = manager.scope();
      const controller = new AbortController();
      abortRef.current = controller;
      onSessionAbort = () => controller.abort();
      scope.signal.addEventListener('abort', onSessionAbort);
      const body = {
        version: profile.version,
        nickname: nick,
        school: school.trim() || null,
        grade: grade.trim() || null,
      };
      const saved = await scope.client.patch<{ saved: boolean; version: number }>(
        '/users/me',
        body,
        {
          signal: controller.signal,
          headers: { 'Idempotency-Key': saveKey.for(body) },
        },
      );
      if (!live.current || !scope.current()) {
        return;
      }
      if (saved?.saved !== true || typeof saved.version !== 'number') {
        setError('资料保存结果尚未确认，请保持表单内容重试');
        return;
      }
      const version = saved.version;
      if (selected) {
        try {
          await uploadAvatar(version, selected, controller.signal);
        } catch (cause) {
          if (!live.current || !scope.current()) {
            return;
          }
          await load().catch(() => undefined);
          if (isUnknownResult(cause)) {
            setRetryVersion(version);
            setError('资料已保存，头像保存结果未知，请保持原图重试上传头像');
          } else {
            setError('资料已保存，头像未保存，请更换图片后重新保存');
          }
          return;
        }
        if (!live.current || !scope.current()) {
          return;
        }
      }
      await load();
      if (!live.current || !scope.current()) {
        return;
      }
      onSaved('个人资料已保存');
    } catch (cause) {
      if (!live.current) {
        return;
      }
      if (isProfileVersionConflict(cause)) {
        const latest = await load().catch(() => undefined);
        if (!live.current) {
          return;
        }
        if (!latest) {
          setError('资料版本已改变，重新读取失败，请关闭弹层后重试');
          return;
        }
        setConflict(latest);
        saveKey.clear();
        setError('资料版本已改变，请确认服务端最新内容后再保存');
      } else if (isIdempotencyConflict(cause)) {
        setError('原操作结果尚未确认，请保持表单内容与原请求身份重试');
      } else if (!scope?.current() || isUnknownResult(cause)) {
        setError('保存结果尚未确认，请保持表单内容与原请求身份重试');
      } else {
        setError(saveFailure(cause));
      }
    } finally {
      if (scope && onSessionAbort) {
        scope.signal.removeEventListener('abort', onSessionAbort);
      }
      abortRef.current = null;
      if (live.current) {
        setBusy(false);
      }
    }
  };

  const retryUpload = async () => {
    if (!selected || retryVersion === undefined || busy || choosingRef.current) {
      return;
    }
    setBusy(true);
    setError('');
    let scope: ReturnType<typeof manager.scope> | undefined;
    let onSessionAbort: (() => void) | undefined;
    try {
      scope = manager.scope();
      const controller = new AbortController();
      abortRef.current = controller;
      onSessionAbort = () => controller.abort();
      scope.signal.addEventListener('abort', onSessionAbort);
      await uploadAvatar(retryVersion, selected, controller.signal);
      if (!live.current || !scope.current()) {
        return;
      }
      await load();
      if (!live.current || !scope.current()) {
        return;
      }
      onSaved('头像已保存');
    } catch (cause) {
      if (!live.current) {
        return;
      }
      if (isProfileVersionConflict(cause)) {
        const latest = await load().catch(() => undefined);
        if (live.current && latest) {
          setRetryVersion(latest.version);
          setError('资料版本已改变，请确认服务端最新内容后重试上传头像');
        } else {
          setError('资料版本已改变，重新读取失败，请关闭弹层后重试');
        }
      } else if (isIdempotencyConflict(cause)) {
        setError('原操作结果尚未确认，请保持原图与原请求身份重试');
      } else if (isUnknownResult(cause)) {
        setError('头像保存结果尚未确认，请保持原图与原请求身份重试');
      } else {
        setError(saveFailure(cause));
      }
    } finally {
      if (scope && onSessionAbort) {
        scope.signal.removeEventListener('abort', onSessionAbort);
      }
      abortRef.current = null;
      if (live.current) {
        setBusy(false);
      }
    }
  };

  return (
    <Sheet
      visible={visible}
      title="个人信息"
      onClose={onClose}
      closable={!busy}
      returnFocus={returnFocus}
    >
      <Text style={styles.account}>账号：{profile.account}</Text>
      <View style={styles.avatarRow}>
        <HomeAvatar
          profile={profile}
          revision={revision}
          previewUri={preview}
          size={72}
        />
        <Button title="上传头像" secondary onPress={chooseAvatar} busy={choosing} />
      </View>
      <Field
        label="昵称"
        value={nickname}
        onChangeText={setNickname}
        maxLength={40}
        autoComplete="nickname"
        editable={!busy}
        placeholder="填写昵称"
      />
      <Field
        label="学校"
        value={school}
        onChangeText={setSchool}
        maxLength={100}
        editable={!busy}
        placeholder="填写学校"
      />
      <Field
        label="年级"
        value={grade}
        onChangeText={setGrade}
        maxLength={32}
        editable={!busy}
        placeholder="填写年级"
      />
      <View style={styles.section}>
        <Text accessibilityRole="header" style={styles.sectionTitle}>
          绑定手机
        </Text>
        <Text style={styles.muted}>尚未绑定手机号</Text>
        <Field
          label="手机号"
          value={phone}
          onChangeText={setPhone}
          keyboardType="phone-pad"
          maxLength={11}
          placeholder="请输入手机号"
        />
        <View style={styles.codeRow}>
          <View style={styles.codeField}>
            <Field
              label="验证码"
              value={code}
              onChangeText={setCode}
              keyboardType="number-pad"
              maxLength={6}
              placeholder="6 位验证码"
            />
          </View>
          <Button
            title="获取验证码"
            secondary
            onPress={() => setNotice('手机号绑定暂未接入')}
          />
        </View>
        <Button
          title="验证并绑定"
          secondary
          onPress={() => setNotice('手机号绑定暂未接入')}
        />
      </View>
      <Feedback text={error} error />
      <Feedback text={notice} />
      {conflict ? (
        <View style={styles.conflict}>
          <Text style={styles.muted}>
            点击更新资料将以服务端内容替换当前编辑。
          </Text>
          <Text style={styles.muted}>
            服务端当前：{conflict.nickname || EMPTY} · {conflict.school || EMPTY} ·{' '}
            {conflict.grade || EMPTY}
          </Text>
          <Button
            title="更新资料"
            secondary
            onPress={() => {
              setNickname(conflict.nickname ?? '');
              setSchool(conflict.school ?? '');
              setGrade(conflict.grade ?? '');
              setConflict(null);
              setError('');
            }}
          />
        </View>
      ) : null}
      {retryVersion !== undefined ? (
        <Button
          title="重试上传头像"
          onPress={retryUpload}
          busy={busy}
          disabled={choosing}
        />
      ) : null}
      <View style={styles.rowButtons}>
        <Button title="取消" secondary onPress={onClose} disabled={busy} grow />
        <Button
          title="保存资料"
          onPress={save}
          busy={busy}
          disabled={conflict !== null || choosing}
          grow
        />
      </View>
      {confirmLogout ? (
        <LogoutConfirm
          onCancel={() => setConfirmLogout(false)}
          onConfirm={onLogout}
          disabled={busy}
        />
      ) : (
        <Button
          title="退出登录"
          danger
          disabled={busy}
          onPress={() => setConfirmLogout(true)}
        />
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  account: { color: colors.muted, fontSize: typography.small + 1 },
  avatarRow: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  section: { gap: 8, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 8 },
  sectionTitle: { color: colors.text, fontSize: typography.body, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: typography.small + 1 },
  codeRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  codeField: { flex: 1 },
  conflict: { gap: 8, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.borderHigh },
  rowButtons: { flexDirection: 'row', gap: 10 },
});
