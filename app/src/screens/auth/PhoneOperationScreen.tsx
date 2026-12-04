import { useEffect, useRef, useState } from 'react';
import { Text } from 'react-native';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/context';
import {
  accountError,
  accountValue,
  FormOperation,
  PASSWORD_HINT,
  passwordError,
} from '../../auth/operations';
import {
  definitelyRejected,
  normalizeMainlandPhone,
  phoneAuth,
  PhoneChallenge,
  PHONE_RESEND_SECONDS,
  retryAria,
  retryLabel,
  submitProtectedPhoneOperation,
} from '../../auth/phoneAuth';
import { useClearOnBlur } from '../../auth/useClearOnBlur';
import type { PhoneReceiptPurpose } from '../../auth/vault';
import {
  Button,
  Feedback,
  Field,
  FieldAction,
  Link,
  Page,
  Panel,
  ui,
} from '../../components/AccountUI';
import { errorMessage, useAction } from './useAction';
import { AuthFormPage } from './AuthFormPage';
import { useSettingsAppearance } from '../../theme/settingsAppearance';

type Purpose = 'registration' | 'password-reset' | PhoneReceiptPurpose;
const copy = {
  registration: { title: '注册', submit: '创建账号' },
  'password-reset': { title: '找回密码', submit: '重置密码' },
  'password-change': { title: '修改密码', submit: '确认修改密码' },
  binding: { title: '绑定手机号', submit: '确认绑定' },
  rebind: { title: '更换手机号', submit: '确认换绑' },
};

export function PhoneOperationScreen({
  purpose,
  onBack,
  onComplete,
  maskedPhone,
}: {
  purpose: Purpose;
  onBack: () => void;
  onComplete: (account: string, notice: string) => void;
  maskedPhone?: string;
}) {
  const { manager, state } = useSession();
  const { appearance, palette } = useSettingsAppearance();
  const caption = [ui.caption, { color: palette.textSecondary }];
  const [account, setAccount] = useState('');
  const [inputPhone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [oldPassword, setOldPassword] = useState('');
  const [code, setCode] = useState('');
  const [oldCode, setOldCode] = useState('');
  const [challenge, setChallenge] = useState<PhoneChallenge>();
  const [newChallenge, setNewChallenge] = useState<PhoneChallenge>();
  const [retryAt, setRetryAt] = useState(0);
  const [newRetryAt, setNewRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [unknown, setUnknown] = useState(false);
  const [newDeliveryUnconfirmed, setNewDeliveryUnconfirmed] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [generating, setGenerating] = useState(false);
  const sendOperation = useRef(new FormOperation()).current;
  const newSendOperation = useRef(new FormOperation()).current;
  const confirmOperation = useRef(new FormOperation()).current;
  const generation = useRef(0);
  const generatingRef = useRef(false);
  const action = useAction();
  const isPublic = purpose === 'registration' || purpose === 'password-reset';
  const rebind = purpose === 'rebind';
  const needsNewPassword = isPublic || purpose === 'password-change';
  const needsPhone = purpose !== 'password-change';
  const phone = normalizeMainlandPhone(inputPhone);
  const retrySeconds = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const newRetrySeconds = Math.max(0, Math.ceil((newRetryAt - now) / 1000));
  const receipt = state.userId ? manager.phoneReceipt(state.userId) : undefined;

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const clearProof = () => {
    setChallenge(undefined);
    setNewChallenge(undefined);
    setCode('');
    setOldCode('');
    setNewDeliveryUnconfirmed(false);
    sendOperation.clear();
    newSendOperation.clear();
    confirmOperation.clear();
  };
  useClearOnBlur(() => {
    generation.current++;
    setOldPassword('');
    setPassword('');
    setConfirmation('');
    setUnknown(false);
    clearProof();
  });

  const updateBoundField =
    (setter: (value: string) => void) => (value: string) => {
      setter(value);
      clearProof();
    };

  const validBase = () => {
    const problem =
      (isPublic ? accountError(account) : passwordError(oldPassword)) ||
      (needsPhone && !phone ? '请输入中国大陆手机号，可加 +86' : undefined) ||
      (purpose === 'registration' ? validNewPassword() : undefined);
    if (problem) {
      throw new Error(problem);
    }
  };
  const validNewPassword = () =>
    passwordError(password) ||
    (password !== confirmation ? '两次密码输入不一致' : undefined);

  const setCooldown = (seconds: number, forNewPhone: boolean) => {
    const time = Date.now();
    setNow(time);
    (forNewPhone ? setNewRetryAt : setRetryAt)(time + seconds * 1000);
  };

  const activeRequest = () => {
    const started = generation.current;
    const currentSession = manager.version();
    return () => started === generation.current && currentSession();
  };

  const suggestAccount = async () => {
    if (generatingRef.current) {
      return;
    }
    const prefix = accountValue(account);
    if (prefix && !/^[a-z][a-z0-9_]{0,30}$/.test(prefix)) {
      action.setMessage('账号只能由字母、数字和下划线组成，并以字母开头');
      action.setFailed(true);
      return;
    }
    if (prefix.length > 31) {
      action.setMessage('账号已达最大长度，无法自动生成');
      action.setFailed(true);
      return;
    }
    generatingRef.current = true;
    setGenerating(true);
    action.setFailed(false);
    try {
      const data = await manager
        .publicClient()
        .post<{ account: string }>(
          '/auth/account-suggestions',
          prefix ? { prefix } : {},
        );
      if (
        typeof data?.account !== 'string' ||
        !/^[a-z][a-z0-9_]{3,31}$/.test(data.account) ||
        !data.account.startsWith(prefix)
      ) {
        throw new Error('账号生成结果无法确认，请重试');
      }
      updateBoundField(setAccount)(data.account);
      action.setMessage('已生成可用账号');
    } catch (error) {
      action.setMessage(errorMessage(error));
      action.setFailed(true);
    } finally {
      generatingRef.current = false;
      setGenerating(false);
    }
  };

  const send = () =>
    action.run(async () => {
      validBase();
      const active = activeRequest();
      const scope = isPublic ? undefined : manager.scope();
      const client = scope?.client ?? manager.publicClient();
      const request = {
        registration: {
          account: accountValue(account),
          phone: phone!,
          password,
        },
        'password-reset': { account: accountValue(account), phone: phone! },
        'password-change': { oldPassword },
        binding: { oldPassword, phone: phone! },
        rebind: { oldPassword, newPhone: phone! },
      };
      const kind = rebind ? 'rebind/old' : purpose;
      const body = request[purpose];
      let data: PhoneChallenge;
      try {
        data = await phoneAuth.challenge(
          client,
          kind,
          body,
          sendOperation.for(body),
          scope?.signal,
        );
      } catch (error) {
        if (
          active() &&
          error instanceof ApiError &&
          (error.status === 429 ||
            (error.status === 503 && error.code === 'SERVICE_UNAVAILABLE'))
        ) {
          const wait = error.retryAfterSeconds ?? PHONE_RESEND_SECONDS;
          setCooldown(wait, false);
          sendOperation.clear();
          if (error.status === 429) {
            throw new Error(
              wait <= 60
                ? `发送过于频繁，请 ${wait} 秒后再试`
                : `发送过于频繁，请 ${Math.ceil(wait / 60)} 分钟后再试`,
            );
          }
        }
        throw error;
      }
      if (!active()) {
        return;
      }
      clearProof();
      setChallenge(data);
      setCooldown(data.retryAfterSeconds, false);
      return purpose === 'password-reset'
        ? '已受理申请。若信息匹配，请查收短信。'
        : rebind
        ? '请查收当前手机号的验证码。'
        : '请查收短信验证码。';
    });

  const sendToNewPhone = () =>
    action.run(async () => {
      if (!challenge) {
        return;
      }
      if (
        !newDeliveryUnconfirmed &&
        Date.parse(challenge.expiresAt) <= Date.now()
      ) {
        throw new Error('旧号验证码已过期，请重新开始换绑');
      }
      if (!/^[0-9]{6}$/.test(oldCode)) {
        throw new Error('请输入六位旧号验证码');
      }
      const scope = manager.scope();
      const active = activeRequest();
      const body = {
        oldPassword,
        newPhone: phone!,
        oldChallengeId: challenge.challengeId,
        oldCode,
      };
      try {
        const data = await phoneAuth.challenge(
          scope.client,
          'rebind/new',
          body,
          newSendOperation.for(body),
          scope.signal,
        );
        if (!active()) {
          return;
        }
        setNewChallenge(data);
        setOldCode('');
        newSendOperation.clear();
        setNewDeliveryUnconfirmed(false);
        setCooldown(data.retryAfterSeconds, true);
        return '已验证当前手机号，请查收新手机号的验证码。';
      } catch (error) {
        if (active()) {
          setNewDeliveryUnconfirmed(!definitelyRejected(error));
          if (
            !definitelyRejected(error) ||
            (error instanceof ApiError && error.status === 429)
          ) {
            setCooldown(
              error instanceof ApiError
                ? error.retryAfterSeconds ?? PHONE_RESEND_SECONDS
                : PHONE_RESEND_SECONDS,
              true,
            );
          }
        }
        throw error;
      }
    });

  const confirm = () =>
    action.run(async () => {
      validBase();
      const submittedChallenge = rebind ? newChallenge : challenge;
      if (!submittedChallenge || !challenge) {
        throw new Error('请先获取验证码');
      }
      if (
        !unknown &&
        [challenge, submittedChallenge].some(
          item => Date.parse(item.expiresAt) <= Date.now(),
        )
      ) {
        throw new Error('验证码已过期，请重新获取');
      }
      if (!/^[0-9]{6}$/.test(code)) {
        throw new Error('请输入六位验证码');
      }
      const problem = needsNewPassword ? validNewPassword() : undefined;
      if (problem) {
        throw new Error(problem);
      }
      const proof = { challengeId: submittedChallenge.challengeId, code };
      const normalized = accountValue(account);
      const active = activeRequest();
      if (isPublic) {
        const body =
          purpose === 'registration'
            ? { ...proof, account: normalized, phone: phone!, password }
            : {
                ...proof,
                account: normalized,
                phone: phone!,
                newPassword: password,
              };
        const client = manager.publicClient();
        try {
          await phoneAuth.confirm(
            client,
            purpose,
            body,
            confirmOperation.for(body),
          );
        } catch (error) {
          if (active()) {
            setUnknown(!definitelyRejected(error));
          }
          throw error;
        }
        if (active()) {
          clearProof();
          setPassword('');
          setConfirmation('');
          onComplete(
            normalized,
            purpose === 'registration'
              ? '注册成功，请登录'
              : '密码已重置，请登录',
          );
        }
        return;
      }

      const body = {
        'password-change': { ...proof, oldPassword, newPassword: password },
        binding: { ...proof, oldPassword, phone: phone! },
        rebind: {
          oldPassword,
          newPhone: phone!,
          oldChallengeId: challenge.challengeId,
          newChallengeId: submittedChallenge.challengeId,
          newCode: code,
        },
      }[purpose];
      // 受保护写入封锁普通会话时会改变 epoch，页面生命周期以焦点代次为准。
      const started = generation.current;
      const completed = await submitProtectedPhoneOperation(
        manager,
        purpose,
        body,
        confirmOperation.for(body),
        () => started === generation.current,
      );
      if (completed) {
        setOldPassword('');
        clearProof();
        setConfirmed(true);
        return '手机号已绑定';
      }
    });

  const keyboardLocked = action.busy || unknown || confirmed || !!receipt;
  const primaryChallenge = rebind ? newChallenge : challenge;
  const form = (
    <>
        {maskedPhone ? (
          <Text style={caption}>已绑定手机号：{maskedPhone}</Text>
        ) : null}
        {rebind ? (
          <Text style={caption}>
            请先验证当前手机号，再验证新手机号。当前手机号无法收码时，本期无法换绑。
          </Text>
        ) : null}
        {isPublic ? (
          <Field
            label="账号"
            autoComplete="username"
            value={account}
            onChangeText={updateBoundField(setAccount)}
            editable={!keyboardLocked}
            action={
              purpose === 'registration' ? (
                <FieldAction
                  title="自动生成"
                  accessibilityLabel="自动生成账号"
                  accessibilityHint="用当前账号前缀生成一个可用账号"
                  busy={generating}
                  disabled={keyboardLocked}
                  onPress={suggestAccount}
                />
              ) : undefined
            }
          />
        ) : (
          <Field
            label={purpose === 'password-change' ? '旧密码' : '当前密码'}
            autoComplete="current-password"
            value={oldPassword}
            onChangeText={updateBoundField(setOldPassword)}
            editable={!keyboardLocked && !newDeliveryUnconfirmed}
            secret
          />
        )}
        {needsPhone ? (
          <Field
            label={
              purpose === 'password-reset'
                ? '已绑定手机号'
                : rebind
                ? '新手机号'
                : '手机号'
            }
            value={inputPhone}
            onChangeText={updateBoundField(setPhone)}
            keyboardType="phone-pad"
            autoComplete="tel"
            prefix="+86"
            editable={!keyboardLocked && !newDeliveryUnconfirmed}
          />
        ) : null}
        {needsNewPassword ? (
          <>
            <Field
              label={purpose === 'registration' ? '密码' : '新密码'}
              autoComplete="new-password"
              value={password}
              onChangeText={
                purpose === 'registration'
                  ? updateBoundField(setPassword)
                  : setPassword
              }
              editable={!keyboardLocked}
              secret
              hint={PASSWORD_HINT}
            />
            <Field
              label={purpose === 'registration' ? '确认密码' : '确认新密码'}
              autoComplete="new-password"
              value={confirmation}
              onChangeText={setConfirmation}
              editable={!keyboardLocked}
              secret
            />
          </>
        ) : null}
        {rebind ? (
          <>
            <Field
              label="旧号验证码"
              autoComplete="sms-otp"
              value={oldCode}
              onChangeText={setOldCode}
              keyboardType="number-pad"
              maxLength={6}
              editable={!keyboardLocked && !newDeliveryUnconfirmed}
              action={
                <FieldAction
                  title={retrySeconds > 0 ? retryLabel(retrySeconds) : '发送'}
                  accessibilityLabel={
                    retrySeconds > 0 ? retryAria(retrySeconds) : '发送旧号验证码'
                  }
                  accessibilityHint="向当前绑定的手机号发送六位验证码"
                  busy={action.busy}
                  disabled={
                    unknown || confirmed || !!receipt || retrySeconds > 0
                  }
                  onPress={send}
                />
              }
            />
            {challenge && !newChallenge ? (
              <Button
                title={
                  newDeliveryUnconfirmed
                    ? '确认新号发码结果'
                    : '验证旧号并向新号发码'
                }
                secondary
                busy={action.busy}
                disabled={
                  !!receipt || (!newDeliveryUnconfirmed && newRetrySeconds > 0)
                }
                onPress={sendToNewPhone}
              />
            ) : null}
          </>
        ) : null}
        {rebind && (newChallenge || newDeliveryUnconfirmed) ? (
          <Button
            title={
              newRetrySeconds > 0
                ? newRetrySeconds + ' 秒后可重新换绑'
                : '重新开始换绑'
            }
            secondary
            disabled={
              action.busy ||
              !!receipt ||
              newRetrySeconds > 0 ||
              retrySeconds > 0
            }
            onPress={() => {
              clearProof();
              action.setMessage('请重新获取旧号验证码。');
              action.setFailed(false);
            }}
          />
        ) : null}
        {!rebind || primaryChallenge ? (
          <Field
            label={rebind ? '新号验证码' : '验证码'}
            autoComplete="sms-otp"
            value={code}
            onChangeText={setCode}
            keyboardType="number-pad"
            maxLength={6}
            editable={!keyboardLocked}
            action={
              rebind ? undefined : (
                <FieldAction
                  title={retrySeconds > 0 ? retryLabel(retrySeconds) : '发送'}
                  accessibilityLabel={
                    retrySeconds > 0 ? retryAria(retrySeconds) : '发送验证码'
                  }
                  accessibilityHint="向填写的手机号发送六位验证码"
                  busy={action.busy}
                  disabled={
                    unknown || confirmed || !!receipt || retrySeconds > 0
                  }
                  onPress={send}
                />
              )
            }
          />
        ) : null}
        {unknown ? (
          <Feedback
            error
            text="原操作结果尚未确认。可使用原请求确认，或通过登录检查账户状态。"
          />
        ) : null}
        {receipt ? (
          <Feedback
            error
            text="原操作结果尚未确认，请返回安全设置查询上次操作。"
          />
        ) : null}
        <Feedback text={action.message} error={action.failed} />
        <Button
          title={unknown ? '确认原操作结果' : copy[purpose].submit}
          solid={isPublic && appearance === 'light'}
          busy={action.busy}
          disabled={!primaryChallenge || confirmed || !!receipt}
          onPress={confirm}
        />
    </>
  );
  if (isPublic) {
    return <AuthFormPage title={copy[purpose].title} onBack={onBack}>{form}</AuthFormPage>;
  }
  return (
    <Page title={copy[purpose].title}>
      <Link title="返回" onPress={onBack} />
      <Panel>{form}</Panel>
    </Page>
  );
}
