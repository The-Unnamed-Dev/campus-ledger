import { Button, Col, Layout, Row, Space, Typography } from 'antd';
import { LogoutOutlined } from '@ant-design/icons';
import type { PendingPublishes } from '../announcements/pending';
import { useAnnouncementHistory } from '../announcements/useAnnouncementHistory';
import { usePublish } from '../announcements/usePublish';
import { useSession, type AdminSession, type SessionOptions } from '../session/useSession';
import { HistoryList } from './HistoryList';
import { LoginScreen } from './LoginScreen';
import { PublishForm } from './PublishForm';

export function AdminApp(options: SessionOptions): React.ReactElement {
  const { session, pending, signIn, notice } = useSession(options);
  if (session === null) {
    return <LoginScreen onSignIn={signIn} notice={notice} />;
  }

  return <AnnouncementConsole key={session.id} session={session} pending={pending} />;
}

function AnnouncementConsole({ session, pending }: {
  session: AdminSession;
  pending: PendingPublishes;
}): React.ReactElement {
  const handleSessionInvalid = () => session.signOut('登录状态已失效，请重新登录');
  const history = useAnnouncementHistory(session.endpoints, {
    initialPage: session.initialHistory,
    onSessionInvalid: handleSessionInvalid,
  });
  const publish = usePublish({
    publish: session.endpoints.publish,
    pending,
    userId: session.userId,
    isCurrent: session.isCurrent,
    onSessionInvalid: handleSessionInvalid,
    onPublished: () => {
      void history.refresh();
    },
  });

  return (
    <Layout className="admin-layout">
      <Layout.Header className="admin-header">
        <div className="admin-header-inner">
          <Typography.Title level={1} className="admin-title">
            青禾记账 · 公告管理
          </Typography.Title>
          <Space>
            <Typography.Text className="admin-identity">管理员 {session.userId}</Typography.Text>
            <Button ghost icon={<LogoutOutlined aria-hidden="true" />} onClick={() => session.signOut('已退出登录')}>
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
