import { useEffect, useRef, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { NativeStackScreenProps } from '@react-navigation/native-stack';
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
import { Brand, Segmented } from '../../components/HomeParts';
import loginKeyHop from '../../assets/login-b-key-hop.png';
import { useSession } from '../../auth/context';
import {
  accountError,
  accountValue,
  FormOperation,
  PASSWORD_HINT,
  passwordError,
} from '../../auth/operations';
import { useClearOnBlur } from '../../auth/useClearOnBlur';
import { directRegistrationEnabled } from '../../auth/registrationMode';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { useSettingsAppearance } from '../../theme/settingsAppearance';
import { typography } from '../../theme/tokens';
import { AuthFormPage } from './AuthFormPage';
import { errorMessage, useAction } from './useAction';
import { ChallengeRegisterScreen } from './AuthScreens';
import { phoneAuthEnabled } from '../../auth/phoneAuth';
import { PhoneOperationScreen } from './PhoneOperationScreen';

type Props<T extends keyof RootStackParamList> = NativeStackScreenProps<
  RootStackParamList,
  T
>;
type Errors = Record<string, string | undefined>;
export function LoginScreen({ navigation, route }: Props<'Login'>) {
  const { manager, state } = useSession();
  const { appearance, palette } = useSettingsAppearance();
  const light = appearance === 'light';
  const [account, setAccount] = useState(route.params?.account ?? '');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const operation = useRef(new FormOperation()).current;
  const action = useAction();
  useClearOnBlur(() => {
    setPassword('');
    operation.clear();
  });
  useEffect(() => {
    if (route.params?.account) {
      setAccount(route.params.account);
    }
  }, [route.params?.account]);
  return (
    <Page solid={light} topInset>
      <Brand subtitle="欢迎回来" />
      <Panel solid={light}>
        <Text accessibilityRole="header" style={[styles.formTitle, { color: palette.text }]}>
          登录
        </Text>
        <Field
          label="账号"
          value={account}
          onChangeText={setAccount}
          error={errors.account}
          autoComplete="username"
          placeholder={phoneAuthEnabled() ? '请输入注册时填写的账号' : undefined}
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
        <Feedback
          text={action.message || state.notice || route.params?.notice}
          error={action.failed}
        />
        <Button
          title="登录"
          solid={light}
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
        <View style={styles.authLinks}>
          <Link title="忘记密码？" onPress={() => navigation.navigate('Forgot')} />
          <Link
            title="注册新账号"
            onPress={() => navigation.navigate('Register')}
          />
        </View>
      </Panel>
      <Image source={loginKeyHop} resizeMode="contain" style={styles.loginArt}
        accessibilityIgnoresInvertColors accessible={false} importantForAccessibility="no" />
      {state.pending ? (
        <Button
          title="重试撤销上次会话"
          secondary
          solid={light}
          onPress={() => action.run(() => manager.revokePending())}
        />
      ) : null}
    </Page>
  );
}

export function RegisterScreen(props: Props<'Register'>) {
  if (phoneAuthEnabled()) {
    return (
      <PhoneOperationScreen
        purpose="registration"
        onBack={() => props.navigation.popTo('Login')}
        onComplete={(account, notice) => props.navigation.popTo('Login', { account, notice })}
      />
    );
  }
  return directRegistrationEnabled() ? (
    <PrdRegisterScreen navigation={props.navigation} />
  ) : (
    <ChallengeRegisterScreen {...props} />
  );
}

// 新版 PRD §7 注册界面：联系方式与验证码保留布局，但空置且校验永真，
// 提交只使用账号与密码调用限定环境的免验证码注册接口，真实创建账号。
export function PrdRegisterScreen({
  navigation,
}: Pick<Props<'Register'>, 'navigation'>) {
  const { manager } = useSession();
  const light = useSettingsAppearance().appearance === 'light';
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [kind, setKind] = useState<'phone' | 'email'>('phone');
  const [contact, setContact] = useState('');
  const [code, setCode] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [generating, setGenerating] = useState(false);
  const generatingRef = useRef(false);
  const operation = useRef(new FormOperation()).current;
  const action = useAction();
  useClearOnBlur(() => {
    setPassword('');
    setConfirmation('');
    setCode('');
    operation.clear();
  });
  const validate = () => {
    const next = {
      account: accountError(account),
      password: passwordError(password),
      confirmation:
        password === confirmation ? undefined : '两次输入的密码不一致',
    };
    setErrors(next);
    return !Object.values(next).some(Boolean);
  };
  const suggestAccount = async () => {
    if (generatingRef.current || action.busy) {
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
      setAccount(data.account);
      setErrors(previous => ({ ...previous, account: undefined }));
      action.setMessage('已生成可用账号');
    } catch (error) {
      action.setMessage(errorMessage(error));
      action.setFailed(true);
    } finally {
      generatingRef.current = false;
      setGenerating(false);
    }
  };
  return (
    <AuthFormPage title="注册" onBack={() => navigation.popTo('Login')}>
        <Field
          label="账号"
          value={account}
          onChangeText={setAccount}
          error={errors.account}
          autoComplete="username-new"
          editable={!action.busy}
          action={
            <FieldAction
              title="自动生成"
              accessibilityLabel="自动生成账号"
              accessibilityHint="用当前账号前缀生成一个可用账号"
              busy={generating}
              disabled={action.busy}
              onPress={suggestAccount}
            />
          }
        />
        <Text style={ui.caption}>以字母开头，4～32 位字母、数字或下划线</Text>
        <Field
          label="密码"
          value={password}
          onChangeText={setPassword}
          error={errors.password}
          secret
          autoComplete="new-password"
          editable={!action.busy}
          hint={PASSWORD_HINT}
        />
        <Field
          label="确认密码"
          value={confirmation}
          onChangeText={setConfirmation}
          error={errors.confirmation}
          secret
          autoComplete="new-password"
          editable={!action.busy}
        />
        <Text style={ui.caption}>联系方式</Text>
        <Segmented
          label="注册联系方式"
          options={[
            { value: 'phone', label: '手机号' },
            { value: 'email', label: '邮箱' },
          ]}
          value={kind}
          onChange={setKind}
        />
        <Field
          label={kind === 'phone' ? '手机号' : '邮箱'}
          value={contact}
          onChangeText={setContact}
          keyboardType={kind === 'phone' ? 'phone-pad' : 'email-address'}
          maxLength={kind === 'phone' ? 11 : 254}
          placeholder={kind === 'phone' ? '请输入手机号' : '请输入邮箱'}
          prefix={kind === 'phone' ? '+86' : undefined}
          editable={!action.busy}
        />
        <Field
          label="验证码"
          value={code}
          onChangeText={setCode}
          keyboardType="number-pad"
          maxLength={6}
          placeholder="6 位验证码"
          editable={!action.busy}
          action={
            <FieldAction
              title="发送"
              accessibilityLabel="发送验证码"
              accessibilityHint="验证码通道暂未接入"
              disabled={action.busy}
              onPress={() => {
                action.setFailed(false);
                action.setMessage('验证码通道暂未接入');
              }}
            />
          }
        />
        <Feedback text={action.message} error={action.failed} />
        <Button
          title="验证并注册"
          solid={light}
          busy={action.busy}
          onPress={() =>
            action.run(async () => {
              if (!validate()) {
                return;
              }
              const request = { account: accountValue(account), password };
              try {
                await manager.publicClient().post(
                  '/auth/dev-registration',
                  request,
                  { headers: { 'Idempotency-Key': operation.for(request) } },
                );
              } catch (error) {
                const status =
                  error instanceof Error && 'status' in error
                    ? (error as { status?: number }).status
                    : undefined;
                if (status === 404) {
                  throw new Error('服务端未启用免验证注册开关，请核对服务端配置');
                }
                throw error;
              }
              setPassword('');
              setConfirmation('');
              setCode('');
              operation.clear();
              navigation.popTo('Login', {
                account: request.account,
                notice: '注册成功，请使用新账号登录',
              });
            })
          }
        />
    </AuthFormPage>
  );
}

// 新版 PRD §7 找回界面：验证码找回的后端能力尚未交付，本页不发请求、不模拟结果。
export function ForgotScreen(props: Props<'Forgot'>) {
  if (phoneAuthEnabled()) {
    return (
      <PhoneOperationScreen
        purpose="password-reset"
        onBack={() => props.navigation.popTo('Login')}
        onComplete={(account, notice) => props.navigation.popTo('Login', { account, notice })}
      />
    );
  }
  return <LegacyForgotScreen {...props} />;
}

function LegacyForgotScreen({ navigation }: Props<'Forgot'>) {
  const { appearance, palette } = useSettingsAppearance();
  const [account, setAccount] = useState('');
  const [kind, setKind] = useState<'phone' | 'email'>('phone');
  const [contact, setContact] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [notice, setNotice] = useState('');
  useClearOnBlur(() => {
    setPassword('');
    setConfirmation('');
    setCode('');
  });
  const pending = () => setNotice('找回密码暂未接入');
  return (
    <AuthFormPage title="找回密码" onBack={() => navigation.popTo('Login')}>
        <Field label="账号" value={account} onChangeText={setAccount} />
        <Text style={[ui.caption, { color: palette.textSecondary }]}>验证方式</Text>
        <Segmented
          label="找回验证方式"
          options={[
            { value: 'phone', label: '手机号' },
            { value: 'email', label: '邮箱' },
          ]}
          value={kind}
          onChange={setKind}
        />
        <Field
          label={kind === 'phone' ? '注册手机号' : '注册邮箱'}
          value={contact}
          onChangeText={setContact}
          keyboardType={kind === 'phone' ? 'phone-pad' : 'email-address'}
          placeholder={
            kind === 'phone'
              ? '请输入注册时绑定的手机号'
              : '请输入注册时绑定的邮箱'
          }
        />
        <Field
          label="验证码"
          value={code}
          onChangeText={setCode}
          keyboardType="number-pad"
          maxLength={6}
          placeholder="6 位验证码"
          action={
            <FieldAction
              title="发送"
              accessibilityLabel="发送验证码"
              accessibilityHint="找回密码的验证码通道暂未接入"
              onPress={pending}
            />
          }
        />
        <Field
          label="新密码"
          value={password}
          onChangeText={setPassword}
          secret
          autoComplete="new-password"
          hint={PASSWORD_HINT}
        />
        <Field
          label="确认新密码"
          value={confirmation}
          onChangeText={setConfirmation}
          secret
          autoComplete="new-password"
        />
        <Feedback text={notice} />
        <Button title="重置密码" solid={appearance === 'light'} onPress={pending} />
    </AuthFormPage>
  );
}

const styles = StyleSheet.create({
  loginArt: { width: '100%', height: 176 },
  formTitle: { fontSize: typography.headline, fontWeight: '700' },
  authLinks: { flexDirection: 'row', justifyContent: 'space-between', gap: 10 },
});
