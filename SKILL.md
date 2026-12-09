---
name: douyin-auto-launch
description: 参数化的抖音选品—素材下载—千川投放全自动流水线。每个账号每天选 10 个品，按销售额下载前 10 个视频，自动建千川计划并发布，发布后通知异常。适用于批量带货投放。选品规则由外部提供，skill 不内置。触发词：自动选品投放、批量带货、auto launch、一键选品投放。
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
| `rank_by` | 否 | `sales_amount` | 下载排序：`sales_amount`（销售额）/ `sales`（销量）/ `play_count` |
| `budget` | 否 | 1000 | 日预算 |
| `material_root` | 否 | `D:/素材` | 素材根目录 |
| `step` | 否 | `all` | `all` / `capture` / `fetch` / `create` / `publish` |
| `skip_nodes` | 否 | — | 逗号分隔，如 `N1,N4` |
| `dry_run` | 否 | false | 只记参数不执行 |
| `skill_root` | 否 | 自动推导 | skill 根目录（默认从脚本所在目录推导，一般无需填） |

选品规则文件（JSON）示例结构：

```json
{
  "filters": [
    { "field": "commission_rate", "min": 30 },
    { "field": "per_order_commission", "min": 5 }
  ],
  "add_to_cart": true
}
```

`field` 可用：`commission_rate` / `per_order_commission` / `sales_text`。规则只描述条件，不含逻辑。

## 节点与执行

| 节点 | 脚本 | 输入 | 输出 | 跳过条件 |
|---|---|---|---|---|
| N0 | （写任务文件） | 参数 | `state/<run_id>/run.json` | run_id 已存在则复用 |
| N1 | `scripts/pick.mjs` | 外部规则 | `selected.json` | 已有完整选品 / skip_nodes |
| N2 | `scripts/download.mjs` | 商品 ID | `materials/*.json` + 视频 | 每品已有 ≥N 条 / skip_nodes |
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

- **N2 下载排序**：抓 `pack_detail` 全量作品 → `format_sales_amount` 转数值 → 降序取前 N → 不足顺延 → 按内容 hash 去重（标题相同不视为重复） → Node 直链下载。
- **N3 计划名**：`日期_佣金率-ROI-每单佣金_系统时间戳`，时间戳取系统默认值，只替换中间字段。
- **N3 标题**：数量 = 视频数，每条 ≤55 字，自动去重；素材标题来自作者+销量+原视频标题。
- **N4 发布**：与 N3 同页连续执行；弹「全域投放互斥」自动确认；发布后在列表校验计划名。
- **N5 通知**：汇总所有 `post` 复核的 issues，有异常则通知，不阻塞。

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
