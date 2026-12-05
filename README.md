# 冬季滑雪团课履约台

教务可以安排滑雪团课、查看实际可用名额并为学员留位。教练按冻结的大纲记录当班实际授课，财务核对现金或课包扣除。模型中的人员、场地、价格和业务规则属于合成案例，服务仅管理课程承诺及现场记录。

## 运行

需要 Node.js 22.16 或更新版本。依赖安装完成后执行：

```sh
npm run build
npm test
npm run demo
npm start
```

演示通过本机 HTTP 从开班一直办理到部分授课结课和归还课时。服务监听 `127.0.0.1`，默认端口 3000。环境变量 `PORT` 和 `DESK_FILE` 指定端口和 SQLite 文件。此工作台的岗位来自可信本机业务客户端，操作请求带 `X-Desk-Actor` 与 `X-Desk-Role`（`office`、`coach`、`finance`）。写入请求需使用 `Content-Type: application/json` 与 `Idempotency-Key`。同一员工、岗位和请求编号重发原请求时可以取回原回执。不同请求内容须使用新编号。

业务时间统一传 Unix 分钟整数；年龄用北京时间开课日期判定。课程、课包、账段和时段采用开始包含、结束不含的区间，要求覆盖整段时，结束点可以相等。金额使用整数分，课包用整数最小课时单位。权重使用 0–10000，现金或课时收费最终按一次四舍五入。正常教学记录仅允许末项是部分履约，结课时保存真实授课依据及费用。预约暂留到期、取消和全班关闭会适时释放预留；已生成费用及旧收付凭据可以继续回查。

## 教务

- 用 `POST /venues`、`POST /coaches` 与 `POST /products` 登记场地、教练和课型。教练有 `endorsements`、最高可教等级 `highest` 与 `availability`。课型用 `stageLabels`、`stageWeights`、`seatMaximum`、`perCoach`、`cashPrice`、`packUnits`、`lateMinutes`、`lateBps`、`noShowBps`、`holdMinutes` 定义人数和履约规则。板种为 `ski` 或 `board`。等级是 `first`、`foundation`、`turns`、`independent`。
- `GET /lessons/planning` 根据场地、课型、起止时间、课长和人数试算一名教练能承担的窗口。 `POST /lessons` 按 `venue`、`product`、`start`、`end`、`coaches` 和 `seatCount` 开班。可选 `productVersion` 使用已发布的指定版本。 `GET /lessons/:id/roster` 查名册、余量和版本。
- `POST /learners` 登记姓名与 `birth`（YYYY-MM-DD）。 `POST /learners/:id/consents` 登记监护人编号、从何时生效及到何时结束，`revoke-consent` 撤回指定授权。教练可在 `POST /learners/:id/assessments` 提交本人有资质的评定。
- `GET /lessons/options` 可按学员、时段和可选课包查询可报名课程及阻塞。现场用 `POST /bookings` 暂留一席，可填 `pack`。确认操作 `POST /bookings/:id/confirm` 需要当前预留版本 `expected`。该字段在换排班、退出、缩班、开课及出勤更正中也用来防止覆盖已有操作。
- `POST /lessons/:id/capacity` 调整名额时可提交明确要释放的暂留编号；正在授课的班不能直接取消。 `GET /learners/:id/itinerary` 查本人的预约、交付结果与课时余额。

## 教学与收款

- 到开课时间后由该班授权教练调用 `POST /field/lessons/:id/open` 冻结已确认名册。 `POST /field/bookings/:id/checkin` 确认现场资格。 `stages` 接受阶段（从 0 开始）、完成量、时间和备注。 `correct-stage` 可更正本人登记的末项阶段。 `resolve` 按实际情况写入 `taught`、`interrupted`、`excused`、`absent`。
- 班次结束后调用 `POST /field/lessons/:id/close`。所有已确认学员必须有出勤结论；结账失败会撤销该次操作中的所有账单。 `GET /lessons/:id/brief` 可看到尚缺哪一项资料。
- 财务用 `POST /packs` 登记个人课包。用 `POST /payments` 按账单收款，`POST /credits` 根据原付款登记退款。已封存账段不能补写旧业务时间。预览及关账由 `GET /periods/preview` 与 `POST /periods` 提供。关账输入包括起止时间和当前预览的应收、实收、退款、课时与跨段实收。
- `GET /invoices/:id/explain` 展开冻结价格、计算依据、阶段结果和实收记录。 `GET /finance/reconcile` 核查凭据、课包和闭班有无不一致。 `GET /periods/:id` 查当时归入账段的票据。 `GET /audit` 可按 `subject`、`after`、`limit` 查操作索引。

## 团体课包订单

旅行团先整笔购买同一课型的若干份承诺，再由团主联系人在具体班次分发，成员出发前认领。团体承诺与个人课包、个人现金售课在同一课次并行办理，共用真实学位容量。

- 财务用 `POST /group-orders` 开单：付款人 `organizer`、课型 `product`（可指定 `productVersion`）、份额数 `shareCount`、单份单价 `unitPrice`、回收时间 `reclaimAt` 与份额有效期 `until`。课型必须支持课时扣除；开单只建立可分发承诺，不记为联系人本人的课时。
- `POST /group-orders/:id/payments` 登记团买预付，金额不能超过课包总价。 `GET /group-orders` 列出订单，`GET /group-orders/:id` 查看可分发、已占位、已认领、已履约、已退款份额及资金口径，`GET /group-orders/:id/shares` 逐份核对。
- 教务用 `POST /group-orders/:id/shares/:share/holds` 把一份未分发承诺放到指定班次占位（含候选学员），学位与该份额同时从可发余额真实扣减，暂留到期时间不晚于回收时间。团主可对**尚未认领**的占位用 `POST /group-bookings/:id/reassign` 换人、`POST /group-bookings/:id/release` 释放回池。
- 成员通过 `POST /group-bookings/:id/claim` 凭资格复核认领，承诺随即固定给该成员和原课次；已认领承诺不能再被改人或释放，团体学位不能走通用 `/bookings/:id/confirm`。团主改人与成员认领并发时由版本号与 SQLite 事务保证一份占位只归属一人。
- 已认领成员开课前退出走 `POST /bookings/:id/withdraw`：不出个人账单，同一学位与课时按原约定回到团主可再次分发，已被他人使用的份额不会同时成为可分发与可退余额。用个人课包另行确认的学位不属于团池，个人余额与团体份额互不挪用。
- 到 `reclaimAt` 后财务用 `POST /group-orders/:id/reclaim` 回收：未确认占位取消、份额让班组拿回。`disposition=refund` 须带原预付 `payment` 与退款编号 `creditId`，从未履约金额中退回团主；`disposition=retain` 把未确认份额留作有效期内另一次认领。已认领或已履约的承诺不受回收影响。
- 现场签到、阶段与出勤结论沿用同一套名册流程。团体账单只扣课时、不出现金，闭班后对应份额标记为已履约，既不能再分发也不能再退。团体预付与回收退款纳入账段预览、关账和 `/finance/reconcile` 的资金恒等式核对。

源码按课型资格与排班、学位和课包、现场授课、财务凭据与本地接入组织。SQLite 事务在同一提交中保存业务状态和原请求回执。测试包括并发预约、授权撤回、部分履约、迟到退款、团体份额分发认领与回收，以及服务重开后按原请求取回回执。
