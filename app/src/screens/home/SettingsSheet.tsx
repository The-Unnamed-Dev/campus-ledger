import { ComponentRef, RefObject, useState } from 'react';
import { StyleSheet, Text, View , Pressable } from 'react-native';
import { Button } from '../../components/AccountUI';
import { Sheet } from '../../components/Sheet';
import { LogoutConfirm } from '../../components/HomeParts';
import { colors, typography } from '../../theme/tokens';

export function SettingsSheet({
  visible,
  onClose,
  account,
  onChangePassword,
  onPhoneSecurity,
  onReminderSettings,
  onSubscriptions,
  onLogout,
  returnFocus,
}: {
  visible: boolean;
  onClose: () => void;
  account: string;
  onChangePassword: () => void;
  onPhoneSecurity?: () => void;
  onReminderSettings: () => void;
  onSubscriptions: () => void;
  onLogout: () => void;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const [confirmLogout, setConfirmLogout] = useState(false);
  return (
    <Sheet
      visible={visible}
      title="设置"
      onClose={onClose}
      returnFocus={returnFocus}
    >
      <Text style={styles.account}>当前账号：{account}</Text>
      {onPhoneSecurity ? (
        <>
          <Button title="手机号与安全" secondary onPress={onPhoneSecurity} />
          <Text style={styles.account}>绑定、更换手机号或修改密码</Text>
        </>
      ) : (
        <Button title="修改密码" secondary onPress={onChangePassword} />
      )}
      <Button title="提醒设置" secondary onPress={onReminderSettings} />
      <Button title="订阅管理" secondary onPress={onSubscriptions} />
      {confirmLogout ? (
        <LogoutConfirm
          onCancel={() => setConfirmLogout(false)}
          onConfirm={onLogout}
        />
      ) : (
        <View style={styles.rowButtons}>
          <Button title="关闭" secondary onPress={onClose} grow />
          <Button title="退出登录" danger onPress={() => setConfirmLogout(true)} grow />
        </View>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  account: { color: colors.muted, fontSize: typography.small + 1 },
  rowButtons: { flexDirection: 'row', gap: 10 },
});
