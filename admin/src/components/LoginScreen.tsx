/**
 * 管理员登录页。
 *
 * 只做两件事：收集账号密码、把登录结果交给上层。
 * 权限判断不在客户端：普通账号会在 /auth/me 或首个管理接口上拿到 403，
 * 由上层登出并提示（ADR-03 §3.2）。
 */
import { Alert, Button, Card, Form, Input, Typography } from 'antd';
import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { useState } from 'react';

export interface LoginFormValues {
  account: string;
  password: string;
}

export interface LoginScreenProps {
  onSignIn(values: LoginFormValues): Promise<void>;
  /** 上一次操作留下的提示（例如会话过期、已退出）。 */
  notice?: string;
}

export function LoginScreen({ onSignIn, notice }: LoginScreenProps): React.ReactElement {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleFinish = async (values: LoginFormValues): Promise<void> => {
    setSubmitting(true);
    setError('');
    try {
      await onSignIn(values);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '登录失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="login-screen">
      <Card className="login-card">
        <Typography.Title level={2} className="login-title">
          青禾记账 · 管理后台
        </Typography.Title>
        <Typography.Paragraph type="secondary">
          管理账号不开放自助注册，请使用已发放的账号登录。
        </Typography.Paragraph>

        {notice ? (
          <Alert type="warning" showIcon message={notice} className="login-notice" role="status" />
        ) : null}
        {error ? <Alert type="error" showIcon message={error} className="login-notice" role="alert" /> : null}

        <Form<LoginFormValues>
          layout="vertical"
          requiredMark={false}
          onFinish={(values) => void handleFinish(values)}
          disabled={submitting}
        >
          <Form.Item
            label="账号"
            name="account"
            rules={[{ required: true, message: '请输入账号' }]}
          >
            <Input
              prefix={<UserOutlined aria-hidden="true" />}
              autoComplete="username"
              placeholder="管理员账号"
            />
          </Form.Item>
          <Form.Item
            label="密码"
            name="password"
            rules={[{ required: true, message: '请输入密码' }]}
          >
            <Input.Password
              prefix={<LockOutlined aria-hidden="true" />}
              autoComplete="current-password"
              placeholder="登录密码"
            />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={submitting}>
            登录
          </Button>
        </Form>
      </Card>
    </main>
  );
}
