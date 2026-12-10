---
name: douyin-auto-launch
description: 参数化的抖音选品—素材下载—千川投放全自动流水线。每个账号每天选 10 个品，按销量下载前 10 个视频，自动建千川计划并发布，发布后通知异常。适用于批量带货投放。选品规则由外部提供，skill 不内置。触发词：自动选品投放、批量带货、auto launch、一键选品投放。
---

# 抖音自动选品投放流水线

## 铁律

1. **选品规则不内置**。必须由调用方提供 `selection_rule_ref`（规则文件）或在提示词里明确规则。缺规则时 N1 终止，不猜。
2. **参数化，不绑账号**。`run_date` + `account` 必传，账户 ID 从参数来，不在代码里写死。
3. **ROI 只查内嵌快照**（`references/roi-snapshot.md`），忽略系统建议值与黄字预警。
4. **已发布计划一律不理会**：不编辑、不暂停、不复制、不删除。
5. **唯一人工节点是 N5，且不阻塞**：有异常通知，无异常静默。
6. **产品截图不纳入流程**：只下视频，不下封面/详情图。

## 参数

写一个任务文件（默认 `state/_current.json`），字段：

| 字段 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `date` | 是 | — | `YYYY-MM-DD` |
| `account` | 是 | — | 千川账户 ID（aavid） |
| `selection_rule_ref` | 是 | — | 外部选品规则文件路径 |
| `target_count` | 否 | 10 | 每日每账号选品数 |
| `video_top_n` | 否 | 10 | 每品下载视频数 |
| `rank_by` | 否 | `sales` | 下载排序：`sales`（本品销量，默认）/ `sales_amount`（销售额）/ `play_count`（播放量）。文件名前缀跟随此项 |
| `budget` | 否 | 1000 | 日预算 |
| `material_root` | 否 | `D:/素材/<account>` | 素材根目录（默认按账号分目录，账号之间不混放） |
| `profile_id` | 否 | — | ego 浏览器 profile id（多账号隔离用，见「账号隔离」） |
| `step` | 否 | `all` | `all` / `capture` / `fetch` / `create` / `publish` |
| `skip_nodes` | 否 | — | 逗号分隔，如 `N1,N4` |
| `dry_run` | 否 | false | 只记参数不执行 |
| `skill_root` | 否 | 自动推导 | skill 根目录（默认从脚本所在目录推导，一般无需填） |

选品规则文件（JSON）示例结构：

```json
{
  "filters": [
    { "field": "commission_rate", "min": 30 },
    { "field": "price", "max": 40 },
    { "field": "monthly_sales", "min": 10000 },
    { "field": "creator_count", "min": 500, "max": 2000 }
  ],
  "exclude_keywords": ["连衣裙", "羽绒服"],
  "add_to_cart": true
}
```

`field` 可用：`commission_rate` / `per_order_commission` / `price` / `monthly_sales` / `creator_count` / `good_rate` / `in_cart`。
另有 `exclude_keywords` / `exclude_categories` 做名称关键词排除。规则只描述条件，不含逻辑。
写了不支持的字段会在 N1 的 issues 里报 `RULE_FIELD_UNSUPPORTED`，不会静默失效。

> **必须用列表视图**：好评率、带货达人数、销量数值只在**列表视图**里有；缩略图卡片上没有前两个，销量也只是「4.75万」这种文案。脚本会自己切列表视图，切不过去会降级并在 issues 里报 `LIST_VIEW_FAIL`。

## 节点与执行

| 节点 | 脚本 | 输入 | 输出 | 跳过条件 |
|---|---|---|---|---|
| N0 | （写任务文件） | 参数 | `state/<run_id>/run.json` | run_id 已存在则复用 |
| N1 | `scripts/pick.mjs` | 外部规则 | `selected.json` | 已有完整选品 / skip_nodes |
| N2 | `scripts/download.mjs` | 商品 ID + shortId | `detail-urls.json` + `materials/*.json` + 视频 | 每品已有 ≥N 条 / skip_nodes |
| N3 | `scripts/create.mjs` | 选品+素材+ROI | `plans/*.json`（草稿） | 同品已有草稿或已发布 |
| N4 | `scripts/create.mjs` 内 | 草稿 | `published.json` | 已发布 / skip_nodes |
| N5 | `scripts/create.mjs` 内 | 全部异常 | `review_final.json` + 通知 | 显式 skip_nodes |

运行方式（ego-browser 环境）：

`<SKILL_ROOT>` 指 skill 安装目录（脚本会自动从自身位置推导，无需在代码里写死）。

```bash
# 全流程
ego-browser nodejs -e "await import('file:///<SKILL_ROOT>/scripts/pick.mjs')"
ego-browser nodejs -e "await import('file:///<SKILL_ROOT>/scripts/download.mjs')"
ego-browser nodejs -e "await import('file:///<SKILL_ROOT>/scripts/create.mjs')"

# 下载分两步（直链有时效，建议拆开）
# task.step = "capture" 抓直链；task.step = "fetch" 下载落盘
```

> 任务文件默认读 `<SKILL_ROOT>/state/_current.json`，也可用环境变量 `DA_TASK` 指定其他路径。
> `skill_root` 参数可覆盖推导出的根目录（一般不需要）。

## 关键逻辑

- **N1 选品**：切**列表视图** → 按表头列名定位（商品信息/到手价/佣金/好评率/带货达人数/销量/操作）→ 逐行取值 → 规则过滤 → 关键词排除 → 剔已发布。加选品车用**真实鼠标点击**并验证按钮变「已加选品车」（DOM click 对 React 无效）。
- **N2 shortId**：详情页地址是 `merch-promoting?id=<shortId>`，**不是 product_id**。脚本先在选品车列表页点商品标题打开详情页、读地址栏取 shortId，落盘 `detail-urls.json` 供复用；取不到的品直接跳过并报 `NO_SHORTID`，绝不用 product_id 硬拼。
- **N2 抓取**：进详情页 → 注入 hook（XHR + fetch 双路）→ 切「带货数据」再切「带货内容」强制重新请求 → 拦 `pack_detail`。
- **N2 排序**：带货内容**默认就按本品销量降序**，第一页即最高销量，**第一页够 N 条就不翻页**，不够才顺延往后翻（最多 12 页）→ 按 `rank_by` 主键降序，销量/播放做次序 → 不足顺延 → 按内容 hash 去重（标题相同不视为重复）→ Node 直链下载。
- **N3 计划名**：`日期_佣金率-ROI-每单佣金_系统时间戳`，时间戳取系统默认值，只替换中间字段。
- **N3 标题**：数量 = 视频数，每条 ≤55 字，自动去重；素材标题来自作者+销量+原视频标题。
- **N4 发布**：与 N3 同页连续执行；弹「全域投放互斥」自动确认；发布后在列表校验计划名。
- **N5 通知**：汇总所有 `post` 复核的 issues，有异常则通知，不阻塞。

## 账号隔离

多账号并行时，账号之间不允许共享任何状态。隔离分三层，全部由 `account` / `profile_id` 自动决定：

| 层 | 隔离方式 |
|---|---|
| 浏览器登录态 | 每个账号绑定独立 ego profile，通过 `profile_id` 传入；profile 由 `ego-browser import --browser chrome --data-path <Chrome数据目录> --profile Default --no-default` 从对应 Chrome 配置导入生成 |
| 运行状态 | `state/<date>_<account>/`，按天+账号分目录 |
| 跨天数据 | `state/_accounts/<account>/`（已发布清单 `launched_products.json`、选品规则 `selection_rule.json`） |
| 素材 | `D:/素材/<account>/`（未显式给 `material_root` 时的默认值） |

新建一个账号的步骤：

```bash
# 1) 从该账号对应的 Chrome 数据目录导入独立 profile（不要加 --clear-existing-profiles）
ego-browser import --browser chrome --data-path "D:\data\google\ChromeXX" --profile Default --no-default
# 2) 用 profiles() 拿到新 profile 的 id，写进任务文件的 profile_id
```

## 复核机制

- 每节点执行前写 `pre` 记录（输入摘要 + hash），执行后写 `post` 记录（输出摘要 + hash + issues）。
- `review.json` 追加写入，`review_final.json` 存终态。
- 终态只输出计数 + 异常摘要，不输出全量数据，控制 token。

## 幂等

- `run_id = date_account` 唯一。
- 每节点查状态：done/skipped 直接跳过。
- 下载按 `content_id` + hash 去重，已有文件不重下。
- 发布按 `_launched_products.json` 里的 `product_id` 跳过已发布。

## 参考

- `references/roi-snapshot.md`：ROI 对照表快照（版本号、场景、备注、1–59% 全表）。
- `references/pitfalls.md`：已验证的 DOM / 视口 / React / 上传坑位清单。
