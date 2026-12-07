import type { ComponentProps } from 'react';
import { Field, FieldAction } from '../../components/AccountUI';

type Props = Pick<ComponentProps<typeof Field>, 'value' | 'onChangeText' | 'editable' | 'error'> & {
  label?: string;
  send: Omit<ComponentProps<typeof FieldAction>, 'title'> & { title?: string };
};

export function VerificationCodeField({ label = '验证码', send, ...input }: Props) {
  return (
    <Field
      {...input}
      label={label}
      placeholder="6 位验证码"
      autoComplete="sms-otp"
      keyboardType="number-pad"
      maxLength={6}
      action={<FieldAction title="发送" accessibilityLabel="发送验证码" accessibilityHint="发送短信验证码" {...send} />}
    />
  );
}
