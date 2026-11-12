import { ComponentRef, RefObject, useState } from 'react';
import { StyleSheet, Text, View , Pressable } from 'react-native';
import { Button, Feedback, Field } from '../../components/AccountUI';
import { Sheet } from '../../components/Sheet';
import { EMPTY, periodName, periodRange, Period } from '../../components/HomeParts';
import { colors, typography } from '../../theme/tokens';

export function BudgetSheet({
  visible,
  onClose,
  period,
  returnFocus,
}: {
  visible: boolean;
  onClose: () => void;
  period: Period;
  returnFocus?: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const [amount, setAmount] = useState('');
  const [notice, setNotice] = useState('');
  const name = periodName(period);
  return (
    <Sheet
      visible={visible}
      title={`设置${name}预算`}
      onClose={onClose}
      returnFocus={returnFocus}
    >
      <Text style={styles.range}>
        {periodRange(period)} · {name}已支出 {EMPTY}
      </Text>
      <Field
        label="预算金额（元）"
        value={amount}
        onChangeText={setAmount}
        keyboardType="decimal-pad"
        maxLength={16}
        placeholder="例如 1500"
      />
      <Text style={styles.hint}>
        当前未设置。周预算和月预算分别设置，互不影响。
      </Text>
      <Feedback text={notice} />
      <View style={styles.rowButtons}>
        <Button title="取消" secondary onPress={onClose} grow />
        <Button
          title="保存"
          onPress={() => setNotice('预算设置暂未接入')}
          grow
        />
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  range: { color: colors.muted, fontSize: typography.small + 1 },
  hint: { color: colors.muted, fontSize: typography.small },
  rowButtons: { flexDirection: 'row', gap: 10 },
});
