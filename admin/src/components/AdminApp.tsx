/**
 * 管理端主页面（公告管理）。
 *
 * 这一层只做编排：会话、发布表单、发布记录三块状态在此拼装，并把
 * 「会话失效 → 登出」这条路径统一处理。业务规则在 hooks 与 api/ 里。
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Button, Col, Layout, Row, Space, Typography } from 'antd';
import { LogoutOutlined } from '@ant-design/icons';
import { isSessionInvalid } from '../api/client';
import { useAnnouncementHistory } from '../announcements/useAnnouncementHistory';
import { usePublish } from '../announcements/usePublish';
import { useSession } from '../session/useSession';
import { HistoryList } from '../components/HistoryList';
import { LoginScreen } from '../components/LoginScreen';
import { PublishForm } from '../components/PublishForm';

export interface AdminAppProps {
  /** 测试注入：同源部署时留空，请求走相对路径。 */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function AdminApp({ baseUrl, fetchImpl }: AdminAppProps): React.ReactElement {
  const session = useSession({
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  const { state, signIn, signOut, notice, setNotice } = session;

  // history/publish 依赖 endpoints 与 pending，两者在会话生命周期内稳定。
  const source = useMemo(() => ({ history: state.endpoints.history }), [state.endpoints]);

  const handleSessionInvalid = useCallback(() => {
    // 待确认公告不清：它按 userId 归档，重新登录后可恢复。
    void signOut('登录状态已失效，请重新登录');
  }, [signOut]);

  const history = useAnnouncementHistory(source, { onSessionInvalid: handleSessionInvalid });

  const publish = usePublish({
    publish: state.endpoints.publish,
    pending: state.pending,
    userId: state.userId ?? '',
    onSessionInvalid: handleSessionInvalid,
    onPublished: () => {
      void history.refresh();
    },
  });

  // 登录成功后恢复该管理员的待确认公告。首屏记录已在登录时取回，
  // 由 handleSignIn 交给 history.seed，这里不再重复请求。
  const userId = state.userId;
  const restoredFor = useRef<string | null>(null);
  const restore = publish.restore;
  const pending = state.pending;
  useEffect(() => {
    if (userId === null) {
      restoredFor.current = null;
      return;
    }
    if (restoredFor.current === userId) return;
    restoredFor.current = userId;
    // 只有原管理员能恢复自己的待确认公告（docs/api/issue-106-announcements.md）。
    restore(pending.get(userId));
  }, [userId, restore, pending]);

  const handleSignIn = useCallback(
    async (values: { account: string; password: string }) => {
      try {
        // 首屏记录同时充当管理权限校验：普通账号在这里拿到 403，
        // 登录失败并停在登录页，不会先进入管理界面再被踢出。
        const { verified } = await signIn(values.account, values.password, (endpoints) =>
          endpoints.history(),
        );
        if (verified !== undefined) history.seed(verified);
        setNotice('');
      } catch (error) {
        // 401 是账号或密码错误；403 说明账号存在但不是管理员（由首屏请求产生）。
        // 两者都要把令牌丢掉——signIn 已在失败路径清理。
        if (isSessionInvalid(error)) {
          throw new Error(
            error instanceof Error && error.message !== '' ? error.message : '账号或密码不正确',
          );
        }
        throw error;
      }
    },
    [signIn, setNotice, history],
  );

  const handleSignOut = useCallback(() => {
    history.reset();
    void signOut('已退出登录');
  }, [history, signOut]);

  if (state.userId === null) {
    return <LoginScreen onSignIn={handleSignIn} notice={notice} />;
  }

  return (
    <Layout className="admin-layout">
      <Layout.Header className="admin-header">
        <div className="admin-header-inner">
          <Typography.Title level={1} className="admin-title">
            青禾记账 · 公告管理
          </Typography.Title>
          <Space>
            <Typography.Text className="admin-identity">管理员 {state.userId}</Typography.Text>
            <Button ghost icon={<LogoutOutlined aria-hidden="true" />} onClick={handleSignOut}>
              退出登录
            </Button>
          </Space>
        </div>
      </Layout.Header>
      <Layout.Content className="admin-content">
        <Row gutter={[24, 24]}>
          <Col xs={24} lg={10}>
            <PublishForm publish={publish} />
          </Col>
          <Col xs={24} lg={14}>
            <HistoryList history={history} />
          </Col>
        </Row>
      </Layout.Content>
    </Layout>
  );
}
