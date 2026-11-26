import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { AdminApp } from './components/AdminApp';
import { tokens } from './theme/tokens';
import './styles.css';

const container = document.getElementById('root');
if (container === null) {
  // 入口 HTML 与脚本不匹配属于构建缺陷；显式失败比白屏更好排查。
  throw new Error('缺少挂载点 #root');
}

createRoot(container).render(
  <StrictMode>
    <ConfigProvider
      locale={zhCN}
      theme={{
        token: {
          colorPrimary: tokens.colorPrimary,
          colorSuccess: tokens.colorSuccess,
          colorWarning: tokens.colorWarning,
          colorError: tokens.colorError,
          colorInfo: tokens.colorInfo,
          colorBgLayout: tokens.colorBgLayout,
          colorBorder: tokens.colorBorder,
          colorText: tokens.colorText,
          colorTextSecondary: tokens.colorTextSecondary,
          borderRadius: tokens.borderRadius,
        },
      }}
    >
      <AntApp>
        <AdminApp />
      </AntApp>
    </ConfigProvider>
  </StrictMode>,
);
