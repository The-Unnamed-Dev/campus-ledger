import { ComponentRef, RefObject, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Button, Feedback, Field } from '../components/AccountUI';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { darkHomeColors, lightHomeColors } from '../theme/homeColors';
import { colors, radius, spacing, typography } from '../theme/tokens';
import { CampusSnapshot, COINS_PER_POINT } from './campus';
import { useCampusExchange } from './useCampusExchange';

export function CampusExchangeSheet({ campus, stale, exchange, onClose, returnFocus }: {
  campus: CampusSnapshot; stale: boolean; exchange: ReturnType<typeof useCampusExchange>; onClose: () => void;
  returnFocus: RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { appearance } = useHomeAppearance();
  const palette = appearance === 'light' ? lightHomeColors : {
    ...darkHomeColors, text: colors.text, textSecondary: colors.textSecondary,
  };
  const [input, setInput] = useState('1');
  const { available, weekRemaining } = campus.exchange;
  const max = Math.min(Math.floor(campus.coins / COINS_PER_POINT), weekRemaining);
  const points = exchange.pending?.points ?? (/^[1-9][0-9]?$/.test(input) ? Number(input) : 0);
  const canSubmit = !!exchange.pending || (available && !stale && points > 0 && points <= max);
  const status = stale ? '校园余额尚未同步，请刷新首页后兑换'
    : !available ? '积分兑换暂不可用'
      : weekRemaining === 0 ? '本周兑换额度已用完'
        : max === 0 ? '青禾币余额不足，攒到 100 枚即可兑换'
          : '';
  const feedback = exchange.feedback ?? (exchange.pending
    ? { text: '上次兑换结果尚未确认，请重试原兑换', error: true }
    : { text: status, error: false });

  return (
    <Sheet visible title="青禾币兑换积分" appearance="homeSettings" onClose={onClose} closable={!exchange.busy}
      returnFocus={returnFocus}
      footer={<Button title={exchange.pending ? '重试原兑换' : '确认兑换'} colorScheme={appearance}
        busy={exchange.busy} disabled={!canSubmit} onPress={() => { exchange.submit(points); }} />}>
      <Text style={[styles.rate, { color: palette.text }]}>100 青禾币 = 1 积分</Text>
      <View style={[styles.summary, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        {[
          ['青禾币余额', `${campus.coins} 枚`],
          ['本周剩余额度', `${weekRemaining} 积分`],
          ['当前最多可兑', `${available && !stale ? max : '—'} 积分`],
        ].map(([label, value]) => (
          <View key={label} style={styles.row}>
            <Text style={[styles.label, { color: palette.textSecondary }]}>{label}</Text>
            <Text style={[styles.value, { color: palette.text }]}>{value}</Text>
          </View>
        ))}
      </View>
      <Field label="兑换积分" value={exchange.pending ? String(exchange.pending.points) : input}
        onChangeText={value => { setInput(value); exchange.clearFeedback(); }} keyboardType="number-pad"
        editable={!exchange.pending && !exchange.busy && available && !stale && max > 0} colorScheme={appearance}
        error={!exchange.pending && available && !stale && max > 0 && !canSubmit ? `请输入 1 至 ${max} 的整数` : undefined} />
      {canSubmit ? (
        <Text style={[styles.value, { color: palette.text }]}>本次扣除 {points * COINS_PER_POINT} 青禾币</Text>
      ) : null}
      <Feedback text={feedback.text} error={feedback.error} colorScheme={appearance} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  rate: { fontSize: typography.body, fontWeight: '600' },
  summary: { padding: spacing.md, gap: spacing.sm, borderWidth: 1, borderRadius: radius.md },
  row: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: spacing.xs },
  label: { fontSize: typography.form },
  value: { fontSize: typography.form, fontWeight: '700' },
});
