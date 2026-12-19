/** docs/api/issue-183-admin-pagination.md */
export const PAGE_SIZE = 20;

export interface ListPage<T> {
  items: T[];
  page: number;
  total: number;
}
