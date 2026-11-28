/**
 * 公告发布表单。
 *
 * 只有「拟定 + 发布」两步：没有可见范围选择控件，也不提交 account（ADR-03 §2.3）。
 * 这不是省略，而是产品约定：管理端手动发布只面向全员；定向公告由 #105 的资料
 * 变更流程在服务端自动写入，不经人工操作。
 *
 * 字符上限与后端 DTO 一致（标题 120、正文 4000），用 maxLength 在输入层拦住，
 * 避免把必然失败的请求发到服务端。
 */
import { Alert, Button, Card, Form, Input, Space, Typography } from 'antd';
import { SendOutlined } from '@ant-design/icons';
import type { PublishController } from '../announcements/usePublish';

export const TITLE_MAX = 120;
export const BODY_MAX = 4000;

export interface PublishFormProps {
  publish: PublishController;
  onCancel?: () => void;
}

const TONE_TO_ALERT = {
  idle: null,
  info: 'info',
  success: 'success',
  warning: 'warning',
  error: 'error',
} as const;

export function PublishForm({ publish, onCancel }: PublishFormProps): React.ReactElement {
  const alertType = TONE_TO_ALERT[publish.tone];
  return (
    <Card className="publish-card" variant="borderless">
      <Typography.Paragraph type="secondary" className="publish-hint">
        发布的公告对所有用户可见。定向通知由系统在用户资料变更时自动发出，不在此处操作。
      </Typography.Paragraph>

      {alertType !== null && publish.message !== '' ? (
        <Alert
          type={alertType}
          showIcon
          message={publish.message}
          className="publish-status"
          // 发布结果是异步产生的，用 live region 让读屏用户也能得到反馈。
          role="status"
        />
      ) : null}

      <Form layout="vertical" requiredMark={false}>
        {/* htmlFor + id 成对出现：表单是受控的、没有走 Form.Item 的 name 自动绑定，
            所以标签必须显式关联控件，否则读屏用户听到的是一个没有名字的输入框。 */}
        <Form.Item label="标题" htmlFor="announcement-title" required>
          <Input
            id="announcement-title"
            value={publish.title}
            onChange={(event) => publish.setTitle(event.target.value)}
            maxLength={TITLE_MAX}
            showCount
            disabled={publish.submitting}
            placeholder="例如：系统维护通知"
          />
        </Form.Item>
        <Form.Item label="正文" htmlFor="announcement-body" required>
          <Input.TextArea
            id="announcement-body"
            value={publish.body}
            onChange={(event) => publish.setBody(event.target.value)}
            maxLength={BODY_MAX}
            showCount
            rows={7}
            disabled={publish.submitting}
            placeholder="公告内容，按纯文本展示"
          />
        </Form.Item>
        <Form.Item>
          <Space className="publish-actions">
            {onCancel && <Button disabled={publish.submitting} onClick={onCancel}>取消</Button>}
            <Button
              type="primary"
              icon={<SendOutlined aria-hidden="true" />}
              loading={publish.submitting}
              onClick={() => void publish.submit()}
            >
              发布公告
            </Button>
          </Space>
        </Form.Item>
      </Form>
    </Card>
  );
}
