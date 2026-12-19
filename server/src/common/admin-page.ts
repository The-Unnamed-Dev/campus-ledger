import { IsOptional, Matches, ValidateBy } from 'class-validator';

const PAGE_SIZE = 20;

export function validAdminPage(value: unknown, before?: string): boolean {
  return before === undefined && typeof value === 'string' && /^[1-9][0-9]{0,8}$/.test(value);
}

export class AdminPageQuery {
  @IsOptional() @Matches(/^[a-f0-9]{32}$/)
  before?: string;

  @IsOptional()
  @ValidateBy({
    name: 'adminPage',
    validator: { validate: (value, args) => validAdminPage(value, (args?.object as AdminPageQuery).before) },
  })
  page?: string;
}

/** 在调用方已授权的同一快照内执行。旧游标请求仍只读一次明细，不额外计数。 */
export async function adminListPage<T extends { id: string }>(
  requested: string | undefined,
  cursorSize: number,
  count: () => Promise<number>,
  read: (window: { skip?: number; take: number }) => Promise<T[]>,
) {
  if (requested === undefined) {
    const rows = await read({ take: cursorSize + 1 });
    const items = rows.slice(0, cursorSize);
    return { items, nextBefore: rows.length > cursorSize ? items.at(-1)!.id : null };
  }

  const total = await count();
  const page = Math.min(Number(requested), Math.max(1, Math.ceil(total / PAGE_SIZE)));
  const items = total === 0 ? [] : await read({ skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE });
  return { items, page, total };
}
