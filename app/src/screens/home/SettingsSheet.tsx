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
  onLogout,
  returnFocus,
}: {
  visible: boolean;
  onClose: () => void;
  account: string;
  onChangePassword: () => void;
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
      <Button title="修改密码" secondary onPress={onChangePassword} />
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
