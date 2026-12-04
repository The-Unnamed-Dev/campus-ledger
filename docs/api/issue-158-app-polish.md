# #158 小禾账单范围与每日记账任务交接

权威行为见 [Spec 11 §1、§3](../specs/spec_11_小禾消费问答契约.md#1-授权状态和年份) 和 [Spec 09 §2.4](../specs/spec_09_签到积分与任务契约.md#24-每日记账任务切换)。产品定案见 [#158](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/158)。

| 接口 | 兼容说明 |
| --- | --- |
| `GET /ai/consent` | 新增 `extendedGranted`，表示当前基础授权版本拥有全部年份授权。旧 App 可忽略。 |
| `PUT /ai/consent` | 现有请求仍受理。新版首次点发送时打开主题弹窗，确认后传 `{ revision, granted: true, extended: true }`。撤回沿用 `{ revision, granted: false }`。未知结果先查询，不能自行升权。 |
| 问答流 | 继续使用原问题、可选 `dateRange` 和原操作键。默认年份由服务端按北京时间判定，返回账单依据为实际日期范围。旧客户端明确在前台会话选择的年份仍只对该会话有效。 |
| `GET /engagement/summary` | 切换后新增 `recordTask: { kind: 'record', state, reward }`，保留原 `tasks` 数组。新版使用 `recordTask` 及原签到、小禾任务。旧服务没有 `recordTask` 时可打开记账面板，奖励显示待确认。 |
| `GET /engagement/points/entries` | 新记账奖励以兼容的 `reason: 'import'` 加 `taskPurpose: 'record'` 传给客户端。新版显示「记一笔账」，旧版可解析并沿用旧标签。数据库保留实际奖励原因。 |
| `GET /engagement/imports/:batchId` | 保留历史回执。切换日后新增批次会完成原确认流程，可得 `pending` 后 `not_granted`。 |

先执行兼容新增的授权迁移，再部署服务。旧账号的全部年份授权默认关闭。新版 App 收不到服务端的明确确认时保持草稿并阻止发送；旧服务仍能使用原授权协议，撤回后的新版本不能复活旧授权。回退前按 Spec 11 暂停新问答，用兼容服务核对在途问答及积分，再恢复。

全部服务实例升级并排空旧记账写入方后，为所有实例统一设置 `ENGAGEMENT_RECORD_TASK_START_DAY=YYYY-MM-DD` 为未来同一个北京时间业务日，经健康检查及验证后切换。切换日开始后停止覆盖该日期。旧 App 仍显示旧任务入口，发布新版 App 时同步说明导入不再有每日奖励。

切换后回退 App 可继续使用兼容 API。后端回退须保留兼容的记账事件生产者和消费者；可暂停消费并保留待处理事件。需要退回更早服务时，先停止相关写入、排空并核对待处理事件，恢复到支持新规则的版本后再打开写入，避免漏记。任何恢复都不改写历史流水，也不通过重做账务补偿奖励。
