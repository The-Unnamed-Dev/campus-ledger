/**
 * 发布记录列表。
 *
 * 四个状态都必须实现（admin/AGENTS.md §4.1）：加载中、空数据、错误、无权限。
 * 无权限由上层登出处理，这里只负责把 401/403 交出去，不显示成「加载失败」。
 */
import { Alert, Button, Empty, List, Skeleton, Tag, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import type { AnnouncementReceipt } from '../api/endpoints';
import type { HistoryController } from '../announcements/useAnnouncementHistory';

export interface HistoryListProps {
  history: HistoryController;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function audienceLabel(row: AnnouncementReceipt): string {
  // 管理端只发全员公告，targetAccount 必为 null；这里仍按字段渲染，
  // 以便将来后端出现系统写入的定向公告时不会显示成「全员」而误导审计。
  return row.targetAccount === null ? '全员' : `指定账号 ${row.targetAccount}`;
}

export function HistoryList({ history }: HistoryListProps): React.ReactElement {
  const { items, loading, loadingMore, error, loaded, nextBefore } = history;

  return (
    <section aria-labelledby="history-heading" className="history-section">
      <div className="history-toolbar">
        <Typography.Title level={4} id="history-heading" className="history-heading">
          发布记录
        </Typography.Title>
        <Button
          icon={<ReloadOutlined aria-hidden="true" />}
          onClick={() => void history.refresh()}
          loading={loading}
        >
          刷新
        </Button>
      </div>

      {error !== '' ? (
        <Alert type="error" showIcon message={error} role="alert" className="history-error" />
      ) : null}

      {loading && !loaded ? (
        <Skeleton active paragraph={{ rows: 4 }} />
      ) : items.length === 0 ? (
        <Empty description={loaded ? '暂无发布记录' : '尚未加载发布记录'} />
      ) : (
        <div>
          <div className="history-columns" aria-hidden="true"><span>发布日期</span><span>标题</span><span>发布对象</span></div>
          <List
            dataSource={items}
            // 用公告 ID 作为 key：分页追加时不会因索引变化重挂载。
            rowKey="id"
            renderItem={(row) => (
              <List.Item key={row.id} className="history-item">
                <div className="history-columns history-row">
                  <time dateTime={row.publishedAt}>{formatTime(row.publishedAt)}</time>
                  <Typography.Text strong>{row.title}</Typography.Text>
                  <span><Tag color={row.targetAccount === null ? 'green' : 'blue'}>{audienceLabel(row)}</Tag></span>
                </div>
                <Typography.Text type="secondary" className="history-meta">
                  发布者 {row.publisherId} · 编号 {row.id}
                </Typography.Text>
                <Typography.Paragraph className="history-body">{row.body}</Typography.Paragraph>
              </List.Item>
            )}
          />
        </div>
      )}

      {nextBefore !== null ? (
        <Button block onClick={() => void history.loadMore()} loading={loadingMore} className="history-more">
          加载更多
        </Button>
      ) : null}
    </section>
  );
}
