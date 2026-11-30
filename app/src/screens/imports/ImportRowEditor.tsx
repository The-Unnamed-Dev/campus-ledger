import { type ComponentRef, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Button, Feedback, Field } from '../../components/AccountUI';
import { Segmented } from '../../components/HomeParts';
import { Sheet } from '../../components/Sheet';
import { validDate } from '../calendar/calendar';
import type { Category } from '../ledger/ledgerApi';
import { Direction, validateAmount } from '../ledger/ledgerFormat';
import { DatePickerSheet } from '../ledger/LedgerSheets';
import type { ImportRow, RowChoice, RowCorrections } from './importApi';

type Props = {
  review: NonNullable<ImportRow['review']>;
  categories?: Category[];
  disabled: boolean;
  allowAlias: boolean;
  onLoadCategories: () => void;
  onSave: (choice: RowChoice) => void;
  onClose: () => void;
};

export function ImportRowEditor({
  review,
  categories,
  disabled,
  allowAlias,
  onLoadCategories,
  onSave,
  onClose,
}: Props) {
  const { effective, blockers } = review;
  const [direction, setDirection] = useState<Direction | ''>(
    effective.direction ?? '',
  );
  const [amount, setAmount] = useState(effective.amount ?? '');
  const [date, setDate] = useState(effective.occurredOn ?? '');
  const [merchant, setMerchant] = useState(effective.merchant ?? '');
  const [merchantChoice, setMerchantChoice] = useState<'once' | 'alias'>(
    'once',
  );
  const [note, setNote] = useState(effective.note ?? '');
  const [categoryId, setCategoryId] = useState(effective.categoryId);
  const [picker, setPicker] = useState<'date' | 'category'>();
  const [error, setError] = useState<string>();
  const dateButton = useRef<ComponentRef<typeof Pressable>>(null);
  const categoryButton = useRef<ComponentRef<typeof Pressable>>(null);
  const availableCategories = categories?.filter(
    category => category.direction === direction,
  );
  const categoryName = availableCategories?.find(
    category => category.id === categoryId,
  )?.name;

  function save() {
    const result = validateAmount(amount);
    if (!result.amount || !direction || !validDate(date)) {
      setError(
        result.error ??
          (!direction ? '请选择收支方向' : '请输入有效的交易日期'),
      );
      return;
    }
    if ([...merchant].length > 100 || [...note].length > 500) {
      setError('交易对象最多 100 个字符，备注最多 500 个字符');
      return;
    }
    const repair = blockers.includes('CORRECTION_REQUIRED');
    const saveAlias = allowAlias && merchantChoice === 'alias';
    if (saveAlias && (!merchant.trim() || /[\p{Cc}\p{Cs}]/u.test(merchant))) {
      setError('请填写有效的交易对象后再保存个人别名');
      return;
    }
    const corrections: RowCorrections = {};
    if (repair || result.amount !== effective.amount)
      corrections.amount = result.amount;
    if (repair || direction !== effective.direction)
      corrections.direction = direction;
    if (repair || date !== effective.occurredOn) corrections.occurredOn = date;
    if (repair || saveAlias || merchant !== (effective.merchant ?? ''))
      corrections.merchant = merchant || null;
    if (repair || note !== (effective.note ?? ''))
      corrections.note = note || null;
    if (categoryId !== effective.categoryId)
      corrections.categoryId = categoryId;
    setError(undefined);
    onSave({
      decision: 'include',
      ...(Object.keys(corrections).length ? { corrections } : {}),
      ...(review.duplicate ? { duplicateOverride: true } : {}),
      ...(saveAlias ? { saveMerchantAlias: true } : {}),
    });
  }

  return (
    <>
      <Field
        label="金额（元）"
        keyboardType="decimal-pad"
        value={amount}
        onChangeText={setAmount}
        editable={!disabled}
      />
      <Segmented<Direction | ''>
        filledSelection
        label="收支方向"
        options={[
          { value: 'expense', label: '支出' },
          { value: 'income', label: '收入' },
        ]}
        value={direction}
        onChange={next => {
          if (direction !== next) setCategoryId(null);
          setDirection(next);
        }}
        disabled={disabled}
      />
      <Field
        label="交易日期"
        placeholder="YYYY-MM-DD"
        value={date}
        onChangeText={setDate}
        editable={!disabled}
      />
      <Button
        ref={dateButton}
        title="打开日期选择器"
        onPress={() => setPicker('date')}
        secondary
        disabled={disabled}
      />
      <Field
        label="交易对象"
        value={merchant}
        onChangeText={setMerchant}
        editable={!disabled}
      />
      {allowAlias ? (
        <Segmented
          filledSelection
          label="商户修正"
          options={[
            { value: 'once', label: '只改本次' },
            { value: 'alias', label: '保存个人别名' },
          ]}
          value={merchantChoice}
          onChange={setMerchantChoice}
          disabled={disabled}
        />
      ) : null}
      <Field
        label="备注"
        multiline
        value={note}
        onChangeText={setNote}
        editable={!disabled}
      />
      <Button
        ref={categoryButton}
        title={categoryName ?? (categoryId ? '更换分类' : '选择分类')}
        onPress={() => {
          if (!categories) onLoadCategories();
          setPicker('category');
        }}
        disabled={disabled || !direction}
        secondary
      />
      {error ? <Feedback text={error} error /> : null}
      <Button
        title={review.duplicate ? '保留并计入' : '保存并选为入账'}
        onPress={save}
        disabled={disabled}
      />
      <Button
        title="返回详情"
        onPress={onClose}
        disabled={disabled}
        secondary
      />
      {picker === 'date' ? (
        <DatePickerSheet
          visible
          title="选择交易日期"
          value={validDate(date) ? date : undefined}
          onPick={next => {
            if (next) setDate(next);
          }}
          onClose={() => setPicker(undefined)}
          returnFocus={dateButton}
        />
      ) : null}
      {picker === 'category' ? (
        <Sheet
          visible
          title="选择分类"
          onClose={() => setPicker(undefined)}
          returnFocus={categoryButton}
        >
          <View>
            {!categories ? (
              <Button
                title={disabled ? '正在读取分类' : '重试读取分类'}
                onPress={onLoadCategories}
                disabled={disabled}
                secondary
              />
            ) : null}
            <Button
              title="未分类"
              onPress={() => {
                setCategoryId(null);
                setPicker(undefined);
              }}
              secondary
            />
            {availableCategories?.map(category => (
              <Button
                key={category.id}
                title={category.name}
                onPress={() => {
                  setCategoryId(category.id);
                  setPicker(undefined);
                }}
                secondary={categoryId !== category.id}
              />
            ))}
          </View>
        </Sheet>
      ) : null}
    </>
  );
}
