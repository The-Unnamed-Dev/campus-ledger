import { type ComponentRef, useCallback, useRef, useState } from 'react';
import { type Pressable, Text } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSession } from '../../auth/context';
import { phoneAuth, PhoneBinding } from '../../auth/phoneAuth';
import type { PhoneReceiptPurpose } from '../../auth/vault';
import {
  Button,
  Feedback,
  Link,
  Page,
  Panel,
  ui,
} from '../../components/AccountUI';
import { ConfirmationSheet } from '../../components/ConfirmationSheet';
import type { RootStackParamList } from '../../navigation/RootNavigator';
import { PhoneOperationScreen } from '../auth/PhoneOperationScreen';
import { useAction } from '../auth/useAction';
import { useSettingsAppearance } from '../../theme/settingsAppearance';

const receiptText: Record<PhoneReceiptPurpose, string> = {
  'password-change': '上次密码修改已确认成功',
  binding: '上次手机号绑定已确认成功',
  rebind: '上次手机号换绑已确认成功',
};

export function PhoneSecurityScreen({
  navigation,
}: NativeStackScreenProps<RootStackParamList, 'PhoneSecurity'>) {
  const { manager, state } = useSession();
  const action = useAction();
  const { run } = action;
  const { palette } = useSettingsAppearance();
  const caption = [ui.caption, { color: palette.textSecondary }];
  const [binding, setBinding] = useState<PhoneBinding>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'unavailable'>(
    'loading',
  );
  const userId = state.userId;
  const receipt = userId ? manager.phoneReceipt(userId) : undefined;
  const [confirmKey, setConfirmKey] = useState<string>();
  const confirmOpener = useRef<ComponentRef<typeof Pressable>>(null);

  const readBinding = useCallback(
    async (current: () => boolean = () => true) => {
      const scope = manager.scope();
      setStatus('loading');
      try {
        const data = await scope.client.get<{
          userId: string;
          phoneBinding?: PhoneBinding;
        }>('/auth/me', { signal: scope.signal });
        if (!scope.current() || !current()) {
          return;
        }
        const result = data?.phoneBinding;
        if (
          result?.state === 'bound' &&
          typeof result.maskedPhone === 'string' &&
          result.maskedPhone.includes('*') &&
          !/[0-9]{11}/.test(result.maskedPhone)
        ) {
          setBinding(result);
        } else if (result?.state === 'unbound') {
          setBinding({ state: 'unbound', maskedPhone: null });
        } else {
          setStatus('unavailable');
          return;
        }
        setStatus('ready');
      } catch (error) {
        if (scope.current() && current()) {
          setStatus('unavailable');
          throw error;
        }
      }
    },
    [manager],
  );

  useFocusEffect(
    useCallback(() => {
      let active = true;
      run(() => readBinding(() => active));
      return () => {
        active = false;
      };
    }, [readBinding, run]),
  );

  const open = (purpose: PhoneReceiptPurpose) => {
    navigation.navigate('PhoneOperation', {
      purpose,
      maskedPhone: binding?.maskedPhone ?? undefined,
    });
  };

  return (
    <Page title="手机号与安全">
      <Link title="返回" onPress={navigation.goBack} />
      <Panel>
        {status === 'ready' ? (
          binding?.state === 'bound' ? (
            <>
              <Text style={caption}>
                已绑定手机号：{binding.maskedPhone}
              </Text>
              <Button
                title="修改密码"
                disabled={!!receipt || action.busy}
                onPress={() => open('password-change')}
              />
              <Button
                title="更换手机号"
                secondary
                disabled={!!receipt || action.busy}
                onPress={() => open('rebind')}
              />
            </>
          ) : (
            <>
              <Text style={caption}>
                尚未绑定手机号。绑定后可修改或找回密码。
              </Text>
              <Button
                title="绑定手机号"
                disabled={!!receipt || action.busy}
                onPress={() => open('binding')}
              />
            </>
          )
        ) : (
          <Feedback
            text={
              status === 'loading'
                ? '正在读取手机号绑定状态…'
                : '暂时无法读取手机号绑定状态'
            }
            error={status === 'unavailable'}
          />
        )}
        {status === 'unavailable' ? (
          <Button
            title="重试读取"
            secondary
            busy={action.busy}
            onPress={() => run(() => readBinding())}
          />
        ) : null}
        {receipt ? (
          <>
            <Feedback text="上次账号安全操作结果尚未确认，可查询原操作结果。" />
            <Button
              title="查询上次操作"
              secondary
              busy={action.busy}
              onPress={() =>
                run(async () => {
                  const scope = manager.scope();
                  await phoneAuth.receipt(
                    scope.client,
                    receipt.purpose,
                    receipt.key,
                    { signal: scope.signal },
                  );
                  if (!scope.current()) {
                    return;
                  }
                  await manager.clearPhoneReceipt(receipt.userId, receipt.key);
                  await readBinding().catch(() => undefined);
                  return receiptText[receipt.purpose];
                })
              }
            />
            <Button
              title="结束原操作确认"
              secondary
              disabled={action.busy}
              ref={confirmOpener}
              onPress={() => setConfirmKey(receipt.key)}
            />
          </>
        ) : null}
        <Feedback text={action.message} error={action.failed} />
      </Panel>
      {receipt && confirmKey === receipt.key ? <ConfirmationSheet title="结束原操作确认"
        message="原操作结果仍可能未知。结束确认后，可由你重新发起一次操作。"
        cancelLabel="继续查询" confirmLabel="结束确认" returnFocus={confirmOpener}
        onCancel={() => setConfirmKey(undefined)} onConfirm={() => {
          setConfirmKey(undefined);
          run(async () => {
            await manager.clearPhoneReceipt(receipt.userId, receipt.key);
            return '已结束原操作确认';
          });
        }} /> : null}
    </Page>
  );
}

export function ProtectedPhoneOperationScreen({
  route,
  navigation,
}: NativeStackScreenProps<RootStackParamList, 'PhoneOperation'>) {
  return (
    <PhoneOperationScreen
      purpose={route.params.purpose}
      maskedPhone={route.params.maskedPhone}
      onBack={navigation.goBack}
      onComplete={navigation.goBack}
    />
  );
}
