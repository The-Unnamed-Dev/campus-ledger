# 地图空楼产青禾币、金库与兑换上限

对应 [#155](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/155) 和 [Spec 10](../specs/spec_10_青禾校园契约.md)。接口路径、请求字段、响应结构和错误码沿用原契约。

- `GET /game/campus`、`POST /game/builds/sync` 和校园写操作返回的校园快照使用 `campus-v2`。建筑 `staff` 为空时，`hourlyRate` 表示当前天气下的空楼产率。有员工时，该字段表示已占岗位的产率之和。补建响应 `built[].building.hourlyRate` 与校园快照内对应建筑一致。
- 金库按 [Spec 10 §7、§10](../specs/spec_10_青禾校园契约.md#7-青禾币与天气) 应用新上限。升级后的旧余额可能使 `vault.amount` 和 `POST /game/collect` 的 `collected` 高于 `vault.cap`，但最多为旧上限。领取后金库清零，再按新上限累计。派工、离岗、合成和拆除仍在同一事务内先结算旧状态，再修改楼栋或岗位状态。
- 校园快照的 `exchange.weekRemaining` 和 `POST /game/exchanges` 的成功回执按 [Spec 10 §9–10](../specs/spec_10_青禾校园契约.md#9-青禾币兑换积分) 给出当周剩余额度。客户端用服务端剩余额度和钱包余额决定可兑换量。超额仍返回 `409 GAME_EXCHANGE_LIMIT`。

新版 App 先于新版服务分发，兼容旧服务和 `campus-v1` 的历史幂等回执。旧版 App 会拒绝 v2 快照。服务和数据库切换按 [Spec 10 §13.2](../specs/spec_10_青禾校园契约.md#132-启用迁移与回退) 执行。旧校园切换规则时保留历史余额、流水和回执。服务恢复后，可按原幂等键查询结果。若以旧规则评估本周剩余额度，已兑换量达到旧上限的用户剩余额度为 0。
