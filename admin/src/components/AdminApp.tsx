import { Button, Layout, Space, Menu, Typography } from 'antd';
import { LogoutOutlined } from '@ant-design/icons';
import { useEffect, useRef, useState } from 'react';
import type { PendingUserChange } from '../api/users';
import { UsersPanel } from './UsersPanel';
import type { PendingPublishes } from '../announcements/pending';
import { useAnnouncementHistory } from '../announcements/useAnnouncementHistory';
import { usePublish } from '../announcements/usePublish';
import { useSession, type AdminSession, type SessionOptions } from '../session/useSession';
import { HistoryList } from './HistoryList';
import { LoginScreen } from './LoginScreen';
import { PublishForm } from './PublishForm';
import { CredentialsPanel } from './CredentialsPanel';
import type { PendingCredentialChange } from '../api/credentials';
import { BackupExportPanel } from './BackupExportPanel';
import type { PendingBackupExportOp } from '../api/backupExport';

const BASE_TITLE = '管理后台 · 青禾记账';
const VIEW_TITLES: Record<string, string> = {
  announcements: '公告管理',
  users: '用户管理',
  credentials: '小禾密钥管理',
  'backup-export': '备份与导出',
};

export function AdminApp(options: SessionOptions): React.ReactElement {
  const { session, pending, signIn, notice } = useSession(options);
  const userChanges = useRef(new Map<string, PendingUserChange>());
  const credentialChanges = useRef(new Map<string, PendingCredentialChange>());
  const backupExportOps = useRef(new Map<string, PendingBackupExportOp>());
  useEffect(() => {
    if (session === null) document.title = BASE_TITLE;
  }, [session]);
  if (session === null) {
    return <LoginScreen onSignIn={signIn} notice={notice} />;
  }

  return (
    <AnnouncementConsole
      key={session.id}
      session={session}
      pending={pending}
      userChanges={userChanges.current}
      credentialChanges={credentialChanges.current}
      backupExportOps={backupExportOps.current}
    />
  );
}

function AnnouncementConsole({ session, pending, userChanges, credentialChanges, backupExportOps }: {
  session: AdminSession;
  pending: PendingPublishes;
  userChanges: Map<string, PendingUserChange>;
  credentialChanges: Map<string, PendingCredentialChange>;
  backupExportOps: Map<string, PendingBackupExportOp>;
}): React.ReactElement {
  const [view, setView] = useState('announcements');
  const [composing, setComposing] = useState(true);
  const [usersVisited, setUsersVisited] = useState(false);
  const [credentialsVisited, setCredentialsVisited] = useState(false);
  const [backupVisited, setBackupVisited] = useState(false);
  useEffect(() => {
    document.title = `${VIEW_TITLES[view] ?? '管理页面'} · 青禾记账`;
  }, [view]);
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
            青禾记账 · 校园记账管理台
          </Typography.Title>
          <Menu className="admin-nav" aria-label="管理台导航" mode="horizontal" theme="dark"
            selectedKeys={[view]} onClick={({ key }) => {
              if (key === 'users') setUsersVisited(true);
              if (key === 'credentials') setCredentialsVisited(true);
              if (key === 'backup-export') setBackupVisited(true);
              setView(key);
            }} items={[
              { key: 'announcements', label: '公告管理' },
              { key: 'users', label: '用户管理' },
              { key: 'credentials', label: '小禾密钥管理' },
              { key: 'backup-export', label: '备份与导出' },
            ]} />
          <Space>
            <Typography.Text className="admin-identity">
              管理员 {session.account}{session.nickname ? `（${session.nickname}）` : ''}
            </Typography.Text>
            <Button ghost icon={<LogoutOutlined aria-hidden="true" />} onClick={() => session.signOut('已退出登录')}>
              退出登录
            </Button>
          </Space>
        </div>
      </Layout.Header>
      <Layout.Content className="admin-content">
        <div hidden={view !== 'announcements'}>
          <div className={composing ? 'announcement-workspace with-composer' : 'announcement-workspace'}>
            <div className="announcement-records">
              <Typography.Title level={2}>公告管理</Typography.Title>
              <Space className="announcement-actions">
                <Button type="primary" aria-controls="announcement-composer" aria-expanded={composing} onClick={() => setComposing(true)}>撰写公告</Button>
                <Button onClick={() => setComposing(false)}>查看发布记录</Button>
              </Space>
              <HistoryList history={history} />
            </div>
            <aside id="announcement-composer" className="announcement-composer" aria-label="发布公告" hidden={!composing}>
              <div className="composer-header"><Typography.Title level={3}>发布公告</Typography.Title><Button aria-label="关闭发布表单" onClick={() => setComposing(false)}>×</Button></div>
              <PublishForm publish={publish} onCancel={() => setComposing(false)} />
            </aside>
          </div>
        </div>
        {usersVisited && <div className="announcement-records" hidden={view !== 'users'}><UsersPanel session={session} pending={userChanges} /></div>}
        {credentialsVisited && <div className="announcement-records" hidden={view !== 'credentials'}><CredentialsPanel session={session} pending={credentialChanges} /></div>}
        {backupVisited && <div className="announcement-records" hidden={view !== 'backup-export'}><BackupExportPanel session={session} pending={backupExportOps} /></div>}
      </Layout.Content>
    </Layout>
  );
}
