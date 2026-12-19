import { Pagination, Typography } from 'antd';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { PAGE_SIZE } from '../api/page';

interface RecordListProps {
  title: string;
  headingId?: string;
  level?: 3 | 4;
  extra?: ReactNode;
  data: { page: number; total: number } | null;
  disabled: boolean;
  onChange: (page: number) => void;
  children: ReactNode;
}

export function RecordList({ title, headingId, level = 3, extra, data, disabled, onChange, children }: RecordListProps) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const requested = useRef<number | null>(null);

  // 仅主动翻页成功后回到该列表，后台刷新和切换面板不能抢走用户焦点。
  useEffect(() => {
    if (disabled) return;
    if (requested.current !== null && requested.current === data?.page &&
        (document.activeElement === document.body || navigation.current?.contains(document.activeElement))) {
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView?.({ block: 'start' });
    }
    requested.current = null;
  }, [data?.page, disabled]);

  return (
    <div className="record-list">
      <div className="record-toolbar">
        <div className="record-title">
          <Typography.Title ref={heading} id={headingId ?? id} level={level} tabIndex={-1}>{title}</Typography.Title>
          <span aria-live="polite" aria-atomic="true" className="record-count">
            {data && <>共{data.total}条</>}
          </span>
        </div>
        {extra}
      </div>
      {children}
      {data && data.total > PAGE_SIZE && (
        <nav ref={navigation} aria-label={title + '分页'} className="record-pagination">
          <Pagination
            current={data.page} total={data.total} pageSize={PAGE_SIZE}
            showSizeChanger={false} showLessItems disabled={disabled}
            itemRender={(page, type, element) => {
              if (type === 'page') return <span aria-label={'第' + page + '页'}>{page}</span>;
              if (type === 'prev' || type === 'next') {
                const label = type === 'prev' ? '上一页' : '下一页';
                return <span aria-label={label}>{label}</span>;
              }
              return element;
            }}
            onChange={(page) => {
              if (disabled || data.page === page) return;
              requested.current = page;
              onChange(page);
            }}
          />
        </nav>
      )}
    </div>
  );
}
