# douyin-auto-launch

参数化的抖音选品 → 素材下载 → 千川投放全自动流水线，作为 WorkBuddy Skill 使用。

## 特性

- **参数化、不绑账号**：`run_date` + `account` 运行时传入
- **选品规则外置**：skill 不内置选品逻辑，由调用方提供规则文件
- **按销售额下载**：每品取销售额前 10 的视频，不足顺延，内容去重
- **每品一条千川计划**：控成本 + ROI 快照 + 日预算 + 智能优选 + 全部视频 + 等量标题
- **已发布计划不理会**：幂等跳过，不编辑不删除
- **异常通知不阻塞**：发布完成后汇总异常，有则通知

## 目录结构

```
douyin-auto-launch/
├── SKILL.md                  # 入口与规则
├── README.md
├── references/
│   ├── roi-snapshot.md       # ROI 对照表快照（1–59%）
│   └── pitfalls.md           # 已验证的坑位清单
├── scripts/
│   ├── common.mjs            # 公共工具
│   ├── pick.mjs              # N1 选品
│   ├── download.mjs          # N2 素材下载
│   └── create.mjs            # N3/N4/N5 草稿+发布+通知
└── state/                    # 运行时状态（不入库）
```

## 安装

```bash
# 克隆到 WorkBuddy skills 目录
git clone https://github.com/ngaiming/douyin-auto-launch.git ~/.workbuddy/skills/douyin-auto-launch
```

重启 WorkBuddy 后即可通过 `/douyin-auto-launch` 触发。

## 使用

1. 编写选品规则文件（JSON）：

```json
{
  "filters": [
    { "field": "commission_rate", "min": 30 },
    { "field": "per_order_commission", "min": 5 }
  ],
  "add_to_cart": true
}
```

2. 写任务文件 `state/_current.json`：

```json
{
  "date": "2026-12-09",
  "account": "1882892069243092",
  "selection_rule_ref": "/path/to/rule.json",
  "target_count": 10,
  "video_top_n": 10,
  "rank_by": "sales_amount",
  "budget": 1000
}
```

3. 在 ego-browser 环境依次运行 N1 → N2 → N3。

详见 `SKILL.md`。

## 依赖

- WorkBuddy + ego-browser skill
- 浏览器内已登录巨量百应、巨量千川
- Node.js（用于下载直链）

## 许可

仅供个人学习与使用。

---

## 另一个 Skill：guche-video（挂车视频）

`guche-video/` 目录内是电商挂车视频出片 Skill：给产品链接，自动取商品主图，套固定模板生成 5–8 秒竖版展示 MP4（三背景 + 整帧平滑平移 + 品名字幕 + 配乐 + AI 标识）。触发词「挂车视频」。详见 `guche-video/SKILL.md`。
