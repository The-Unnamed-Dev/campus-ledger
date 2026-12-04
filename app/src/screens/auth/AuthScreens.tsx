import { useEffect, useRef, useState } from 'react';
import { Text } from 'react-native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
import {
  Button,
  Feedback,
  Field,
  Link,
  Page,
  Panel,
  ui,
} from '../../components/AccountUI';
import { useSession } from '../../auth/context';
import {
  accountError,
  accountValue,
  contactError,
  FormOperation,
  passwordError,
} from '../../auth/operations';
import { ResetSecret } from '../../auth/resetLink';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { useAction } from './useAction';
import { useClearOnBlur } from '../../auth/useClearOnBlur';
import { PasswordReset } from '../../auth/passwordReset';
import { directRegistrationEnabled } from '../../auth/registrationMode';
import { ApiError } from '../../api/client';
import { useSettingsAppearance } from '../../theme/settingsAppearance';
import { AuthFormPage } from './AuthFormPage';

type Props<T extends keyof RootStackParamList> = NativeStackScreenProps<
  RootStackParamList,
  T
>;
type Errors = Record<string, string | undefined>;

export function LoginScreen({ navigation }: Props<'Login'>) {
  const { manager, state } = useSession();
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const operation = useRef(new FormOperation()).current;
  const action = useAction();
  useClearOnBlur(() => {
    setPassword('');
    operation.clear();
  });
  return (
    <Page title="登录">
      <Panel>
        <Field
          label="账号"
          value={account}
          onChangeText={setAccount}
          error={errors.account}
          autoComplete="username"
          editable={!action.busy}
        />
        <Field
          label="密码"
          value={password}
          onChangeText={setPassword}
          error={errors.password}
          secret
          autoComplete="current-password"
          editable={!action.busy}
        />
        <Feedback text={action.message || state.notice} error={action.failed} />
        <Button
          title="登录"
          busy={action.busy}
          onPress={() =>
            action.run(async () => {
              const next = {
                account: accountError(account),
                password: passwordError(password),
              };
              setErrors(next);
              if (Object.values(next).some(Boolean)) {
                return;
              }
              const body = { account: accountValue(account), password };
              await manager.login(body, operation.for(body));
              setPassword('');
              operation.clear();
            })
          }
        />
        <Link
          title="忘记密码？"
          onPress={() => navigation.navigate('Forgot')}
        />
      </Panel>
      <Button
        title="创建新账号"
        secondary
        disabled={action.busy}
        onPress={() => navigation.navigate('Register')}
      />
      {state.pending ? (
        <Button
          title="重试撤销上次会话"
          secondary
          onPress={() => action.run(() => manager.revokePending())}
        />
      ) : null}
    </Page>
  );
}

export function RegisterScreen(props: Props<'Register'>) {
  return directRegistrationEnabled() ? (
    <DirectRegisterScreen navigation={props.navigation} />
  ) : (
    <ChallengeRegisterScreen {...props} />
  );
}

export function ChallengeRegisterScreen({ navigation }: Props<'Register'>) {
  const { manager } = useSession();
  const { appearance, palette } = useSettingsAppearance();
  const light = appearance === 'light';
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [kind, setKind] = useState<'phone' | 'email'>('email');
  const [contact, setContact] = useState('');
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState<{
    challengeId: string;
    expiresAt: string;
  }>();
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [errors, setErrors] = useState<Errors>({});
  const issue = useRef(new FormOperation()).current;
  const confirm = useRef(new FormOperation()).current;
  const action = useAction();
  useClearOnBlur(() => {
    setPassword('');
    setConfirmation('');
    setCode('');
    setChallenge(undefined);
    issue.clear();
    confirm.clear();
  });
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const body = {
    account: accountValue(account),
    password,
    contactType: kind,
    contact: contact.trim(),
  };
  const validate = () => {
    const next = {
      account: accountError(account),
      password: passwordError(password),
      confirmation:
        password === confirmation ? undefined : '两次密码输入不一致',
      contact: contactError(kind, contact),
    };
    setErrors(next);
    return !Object.values(next).some(Boolean);
  };
  return (
    <AuthFormPage title="注册" onBack={() => navigation.popTo('Login')}>
        <Field
          label="账号"
          value={account}
          onChangeText={setAccount}
          error={errors.account}
          editable={!challenge && !action.busy}
          autoComplete="username-new"
        />
        <Field
          label="密码"
          value={password}
          onChangeText={setPassword}
          error={errors.password}
          secret
          editable={!challenge && !action.busy}
          autoComplete="new-password"
        />
        <Field
          label="确认密码"
          value={confirmation}
          onChangeText={setConfirmation}
          error={errors.confirmation}
          secret
          editable={!challenge && !action.busy}
          autoComplete="new-password"
        />
        <Button
          title={
            kind === 'email'
              ? '验证方式：邮箱（切换为手机）'
              : '验证方式：手机（切换为邮箱）'
          }
          secondary
          solid={light}
          disabled={!!challenge || action.busy}
          onPress={() => setKind(kind === 'email' ? 'phone' : 'email')}
        />
        <Field
          label={kind === 'email' ? '邮箱' : '手机号'}
          value={contact}
          onChangeText={setContact}
          error={errors.contact}
          keyboardType={kind === 'email' ? 'email-address' : 'phone-pad'}
          editable={!challenge && !action.busy}
        />
        {challenge ? (
          <>
            <Field
              label="验证码"
              value={code}
              onChangeText={setCode}
              keyboardType="number-pad"
              autoComplete="sms-otp"
              maxLength={6}
              editable={!action.busy}
              error={errors.code}
            />
            <Text style={[ui.caption, { color: palette.textSecondary }]}>
              {Date.parse(challenge.expiresAt) > now
                ? '请填写收到的 6 位验证码'
                : '验证码已过期，请重新获取'}
            </Text>
          </>
        ) : null}
        <Feedback text={action.message} error={action.failed} />
        <Button
          title={
            retryAt > now
              ? `${Math.ceil((retryAt - now) / 1000)} 秒后可重新获取`
              : challenge
              ? '重新获取验证码'
              : '获取验证码'
          }
          secondary={!!challenge}
          solid={light}
          busy={action.busy}
          disabled={retryAt > now}
          onPress={() =>
            action.run(async () => {
              if (!validate()) {
                return;
              }
              setRetryAt(Date.now() + 60000);
              const result = await manager.publicClient().post<{
                challengeId: string;
                expiresAt: string;
                retryAfterSeconds: number;
              }>('/auth/registration-challenges', body, {
                headers: { 'Idempotency-Key': issue.for(body) },
              });
              setChallenge(result);
              setRetryAt(Date.now() + result.retryAfterSeconds * 1000);
              setCode('');
              issue.clear();
              confirm.clear();
              return '验证码已受理，请查看你的联系方式';
            })
          }
        />
        {challenge ? (
          <>
            <Button
              title="验证并注册"
              solid={light}
              busy={action.busy}
              onPress={() =>
                action.run(async () => {
                  if (!validate()) {
                    return;
                  }
                  if (!/^\d{6}$/.test(code)) {
                    setErrors({ code: '请输入 6 位验证码' });
                    return;
                  }
                  const request = {
                    ...body,
                    challengeId: challenge.challengeId,
                    code,
                  };
                  await manager.publicClient().post('/auth/register', request, {
                    headers: { 'Idempotency-Key': confirm.for(request) },
                  });
                  setPassword('');
                  setConfirmation('');
                  setCode('');
                  setChallenge(undefined);
                  confirm.clear();
                  return '注册成功，请返回登录';
                })
              }
            />
            <Link
              title="修改注册信息"
              onPress={() => {
                setChallenge(undefined);
                setCode('');
                issue.clear();
                confirm.clear();
              }}
            />
          </>
        ) : null}
        {action.failed ? (
          <>
            <Feedback text="可重试原操作确认结果；若原申请持续失败，可结束原申请后重新发起。" />
            <Button
              title="结束原申请并重新获取验证码"
              secondary
              solid={light}
              disabled={action.busy || retryAt > now}
              onPress={() => {
                issue.clear();
                confirm.clear();
                setChallenge(undefined);
                setCode('');
                action.setFailed(false);
                action.setMessage('请点击获取验证码发起新申请');
              }}
            />
            {challenge ? (
              <Button
                title="结束原确认并重新注册"
                secondary
                solid={light}
                disabled={action.busy}
                onPress={() => {
                  confirm.clear();
                  action.setFailed(false);
                  action.setMessage(
                    '请点击验证并注册发起新确认；原操作可能已完成，也可返回登录确认',
                  );
                }}
              />
            ) : null}
          </>
        ) : null}
    </AuthFormPage>
  );
}

type Failure = 'none' | 'validation' | 'conflict' | 'rateLimited' | 'disabled' | 'uncertain' | 'other';

export function DirectRegisterScreen({ navigation }: Pick<Props<'Register'>, 'navigation'>) {
  const { manager } = useSession();
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<Failure>('none');
  const operation = useRef(new FormOperation()).current;
  const action = useAction();
  useClearOnBlur(() => {
    setPassword('');
    setConfirmation('');
    setFailure('none');
    operation.clear();
  });
  const validate = () => {
    const next = {
      account: accountError(account),
      password: passwordError(password),
      confirmation:
        password === confirmation ? undefined : '两次密码输入不一致',
    };
    setErrors(next);
    return !Object.values(next).some(Boolean);
  };
  return (
    <Page title="注册">
      <Panel>
        <Text style={ui.caption}>开发/测试免验证码注册模式</Text>
        <Text style={ui.caption}>账号 4～32 位、字母开头，可含数字与半角下划线；密码 6～128 位，不能是常见弱口令或与账号相同。</Text>
        <Field
          label="账号"
          value={account}
          onChangeText={setAccount}
          error={errors.account}
          editable={!action.busy}
          autoComplete="username-new"
        />
        <Field
          label="密码"
          value={password}
          onChangeText={setPassword}
          error={errors.password}
          secret
          editable={!action.busy}
          autoComplete="new-password"
        />
        <Field
          label="确认密码"
          value={confirmation}
          onChangeText={setConfirmation}
          error={errors.confirmation}
          secret
          editable={!action.busy}
          autoComplete="new-password"
        />
        {failure === 'disabled' ? null : (
          <Feedback text={action.message} error={action.failed} />
        )}
        {failure === 'validation' ? (
          <Feedback text="请检查账号与密码：账号只用半角字母、数字和下划线，密码不能是 123456 等弱口令。" />
        ) : null}
        {failure === 'conflict' ? (
          <Feedback text="账号可能已存在或操作未完成，可返回登录页尝试登录。" />
        ) : null}
        {failure === 'rateLimited' ? (
          <Feedback text="操作过于频繁，请等待 Retry-After 后用原键确认，不要换键或修改配置。" />
        ) : null}
        {failure === 'disabled' ? (
          <Feedback text="服务端未启用免验证注册开关，请核对 server/.env 的 AUTH_DIRECT_REGISTRATION 后重启服务端。" />
        ) : null}
        <Button
          title="注册"
          busy={action.busy}
          onPress={() =>
            action.run(async () => {
              setFailure('none');
              if (!validate()) {
                return;
              }
              const request = { account: accountValue(account), password };
              try {
                await manager.publicClient().post('/auth/dev-registration', request, {
                  headers: { 'Idempotency-Key': operation.for(request) },
                });
              } catch (error) {
                const code = error instanceof ApiError ? error.code : '';
                const status = error instanceof ApiError ? error.status : 0;
                if (status === 400 || code === 'VALIDATION_ERROR') {
                  setFailure('validation');
                } else if (code === 'REGISTRATION_UNAVAILABLE') {
                  setFailure('conflict');
                } else if (status === 429 || code === 'RATE_LIMITED') {
                  setFailure('rateLimited');
                } else if (status === 404 || code === 'NOT_FOUND') {
                  setFailure('disabled');
                } else if (status === 503 || ['SERVICE_UNAVAILABLE', 'NETWORK_ERROR', 'TIMEOUT',
                  'REQUEST_IN_PROGRESS', 'IDEMPOTENCY_CONFLICT'].includes(code)) {
                  setFailure('uncertain');
                } else {
                  setFailure('other');
                }
                throw error;
              }
              setPassword('');
              setConfirmation('');
              operation.clear();
              navigation.navigate('Login');
            })
          }
        />
        {failure === 'uncertain' ? (
          <>
            <Feedback text="可重试原操作确认结果；也可结束原注册后重新发起。" />
            <Button
              title="结束原注册并重新提交"
              secondary
              disabled={action.busy}
              onPress={() => {
                operation.clear();
                setFailure('none');
                action.setFailed(false);
                action.setMessage('请点击注册发起新操作');
              }}
            />
          </>
        ) : null}
      </Panel>
      <Link title="返回登录" onPress={() => navigation.navigate('Login')} />
    </Page>
  );
}

export function ForgotScreen() {
  const { manager } = useSession();
  const [account, setAccount] = useState('');
  const [contact, setContact] = useState('');
  const [kind, setKind] = useState<'email' | 'phone'>('email');
  const [errors, setErrors] = useState<Errors>({});
  const operation = useRef(new FormOperation()).current;
  const action = useAction();
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Page title="找回密码">
      <Panel>
        <Field
          label="账号"
          value={account}
          onChangeText={setAccount}
          editable={!action.busy}
          error={errors.account}
        />
        <Button
          title={
            kind === 'email'
              ? '验证方式：邮箱（切换为手机）'
              : '验证方式：手机（切换为邮箱）'
          }
          secondary
          disabled={action.busy}
          onPress={() => setKind(kind === 'email' ? 'phone' : 'email')}
        />
        <Field
          label={kind === 'email' ? '注册邮箱' : '注册手机号'}
          value={contact}
          onChangeText={setContact}
          editable={!action.busy}
          keyboardType={kind === 'email' ? 'email-address' : 'phone-pad'}
          error={errors.contact}
        />
        <Feedback text={action.message} error={action.failed} />
        <Button
          title={
            retryAt > now
              ? `${Math.ceil((retryAt - now) / 1000)} 秒后可重新申请`
              : '申请重置链接'
          }
          busy={action.busy}
          disabled={retryAt > now}
          onPress={() =>
            action.run(async () => {
              const next = {
                account: accountError(account),
                contact: contactError(kind, contact),
              };
              setErrors(next);
              if (Object.values(next).some(Boolean)) {
                return;
              }
              const body = {
                account: accountValue(account),
                contactType: kind,
                contact: contact.trim(),
              };
              await manager
                .publicClient()
                .post('/auth/password-reset-requests', body, {
                  headers: { 'Idempotency-Key': operation.for(body) },
                });
              operation.clear();
              setRetryAt(Date.now() + 60000);
              return '申请已受理。如信息匹配且通道可用，你将收到重置链接。请使用此 App 打开链接。';
            })
          }
        />
      </Panel>
    </Page>
  );
}

export function ResetScreen({
  credentials,
  close,
}: {
  credentials: ResetSecret;
  close: () => void;
}) {
  const { manager } = useSession();
  const reset = useRef(new PasswordReset(manager)).current;
  useEffect(() => () => reset.cancel(), [reset]);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(false);
  const operation = useRef(new FormOperation()).current;
  const action = useAction();
  return (
    <Page title="设置新密码">
      <Panel>
        {!done ? (
          <>
            <Field
              label="新密码"
              value={password}
              onChangeText={setPassword}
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
            <Feedback
              text={error || action.message}
              error={!!error || action.failed}
            />
            <Button
              title="确认重置密码"
              busy={action.busy}
              onPress={() =>
                action.run(async () => {
                  const problem =
                    passwordError(password) ||
                    (password !== confirmation
                      ? '两次密码输入不一致'
                      : undefined);
                  setError(problem);
                  if (problem) {
                    return;
                  }
                  const body = { ...credentials, password };
                  await reset.submit(body, operation.for(body), () => {
                    setPassword('');
                    setConfirmation('');
                    operation.clear();
                    setDone(true);
                    close();
                  });
                })
              }
            />
          </>
        ) : (
          <Feedback text="密码已重置，请返回登录。" />
        )}
        <Button
          title={done ? '返回登录' : '取消'}
          secondary
          onPress={() => {
            reset.cancel();
            close();
          }}
        />
      </Panel>
    </Page>
  );
}
