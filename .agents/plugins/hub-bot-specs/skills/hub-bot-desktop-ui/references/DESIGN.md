---
name: "Hub-Bot Desktop Design System (Aligned with suzhe-ui)"
profile: "suzhe-ui-apple-2pane"
source_method: "https://github.com/suzhe-ai/suzhe-ui"
platform: "macOS / Cross-Platform Desktop"
theme_default: "system (light-first Apple skeleton + dark + editorial identity)"
tokens:
  colors:
    light:
      bg_white: "#FFFFFF"
      bg_gray: "#F5F5F7"
      bg_track: "#E8E8ED"
      bg_black: "#000000"
      ink_primary: "#1D1D1F"
      ink_secondary: "#6E6E73"
      ink_tertiary: "#86868B"
      ink_body_muted: "#424245"
      line_primary: "#D2D2D7"
      line_subtle: "#E8E8ED"
      accent_blue: "#0071E3"
      accent_blue_hover: "#0077ED"
      link: "#0066CC"
      eyebrow: "#B64400"
      status_ok: "#1D7D38"
      status_ok_bg: "#EAF6ED"
      status_warn: "#B64400"
      status_warn_bg: "#FFF4E5"
      status_err: "#D70015"
      status_err_bg: "#FFF0F1"
      status_live_bg: "rgba(0, 113, 227, 0.08)"
      status_live_ink: "#0058B0"
    dark:
      bg_canvas: "#000000"
      bg_sidebar: "#161617"
      bg_elevated: "#1D1D1F"
      bg_track: "#2C2C2E"
      ink_primary: "#F5F5F7"
      ink_secondary: "#A1A1A6"
      ink_tertiary: "#86868B"
      line_primary: "#38383A"
      line_subtle: "#2C2C2E"
      accent_blue: "#0071E3"
      link: "#2997FF"
      eyebrow: "#FF9F0A"
      status_ok: "#30D158"
      status_warn: "#FF9F0A"
      status_err: "#FF453A"
    editorial:
      light_bg: "#FAF9F5"
      light_surface: "#F0EEE6"
      light_ink: "#1F1E1D"
      dark_bg: "#141413"
      dark_surface: "#262624"
      dark_ink: "#F5F4EF"
      warm_accent: "#D97757"
      radius_card: 24
      radius_control: 10
  typography:
    font_text: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'PingFang SC', 'Noto Sans SC', sans-serif"
    font_display: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', 'PingFang SC', 'Noto Sans SC', sans-serif"
    font_mono: "ui-monospace, 'SF Mono', SFMono-Regular, 'JetBrains Mono', Menlo, monospace"
    font_serif_editorial: "'Source Serif 4', 'Noto Serif SC', 'Songti SC', Georgia, serif"
    cjk_letter_spacing: "0"
    disable_calt: true
    numeric_variant: "tabular-nums"
    scale:
      modal_title: { size: 24, line_height: 28, weight: 600 }
      card_title: { size: 21, line_height: 25, weight: 600 }
      body_reading: { size: 17, line_height: 25, weight: 400 }
      chat_dense: { size: 15, line_height: 23, weight: 400 }
      control_small: { size: 14, line_height: 20, weight: 400 }
      segmented_item: { size: 13, line_height: 17, weight: 500 }
      caption_eyebrow: { size: 12, line_height: 16, weight: 600 }
  radius:
    sm_segmented: 9
    md_field: 12
    alert: 14
    lg_card: 18
    modal: 22
    xl_showcase: 28
    pill: 980
  shadows:
    card_on_gray: "0 1px 2px rgba(0,0,0,0.04), 0 6px 18px rgba(0,0,0,0.05)"
    card_hover: "0 2px 6px rgba(0,0,0,0.05), 0 18px 40px rgba(0,0,0,0.10)"
    modal: "0 40px 100px rgba(0,0,0,0.32)"
    float_dark: "0 18px 44px rgba(0,0,0,0.42), inset 0 0 0 0.5px rgba(255,255,255,0.12)"
  motion:
    ease_default: "cubic-bezier(0.28, 0.11, 0.32, 1)"
    ease_out: "cubic-bezier(0, 0, 0.5, 1)"
    spring: "cubic-bezier(0.2, 0.9, 0.25, 1.02)"
    ease_apple_morph: "cubic-bezier(0.32, 0.72, 0, 1)"
    ease_glide_slider: "cubic-bezier(0.16, 1, 0.3, 1)"
  layout:
    window_default: { width: 1248, height: 820 }
    nav_height: 48
    sidebar_width: 252
    chat_max_width: 740
    modal_width: 560
    grid_base: 4
    grid_major: 8
    line_height_step: 4
---

# DESIGN.md — Hub-Bot Desktop（对齐 `suzhe-ui` 苹果风格设计系统）

> **核心信条**：**骨架克制。一页一个主角。元素更少。每台设备都流畅。**

---

## 1. 语气分工（Page Registers · 一页一种语气）

遵循 `suzhe-ui` 页面分类法，Hub-Bot 电脑端严格区分两类时刻，共用间距、动效与焦点蓝规则：

1. **日常主工作台 & 渠道弹窗（苹果原生骨架 · 工具 × 商务语气）**：
   - 底色仅用 `#FFFFFF`（主对话舞台）、`#F5F5F7`（左侧 `252px` 导航树与白底内嵌容器）、`#E8E8ED`（分段控件轨道）；深色模式跟随系统切换至 `#000000` / `#161617` / `#1D1D1F`。
   - 系统无衬线字体（SF Pro + 苹方）、唯一强调色 **Apple Blue `#0071E3`**、胶囊主按钮（`980px`）。
2. **首次连接 Token 解锁 / 关于我们（身份时刻 · `.editorial` 编辑语气）**：
   - 暖纸白 `#FAF9F5`（深色暖黑 `#141413`），左侧一句衬线大字宣言 + `24px` 圆角 `1px` 细框卡片，主按钮采用**墨色反相按钮**（`#1F1E1D` 白字 / `#F5F4EF` 黑字，高 `44px`，圆角 `10px`，不用蓝色胶囊）。

---

## 2. 色彩与「卡片随底色而定」法则

### 2.1 底色分区与无框感
- **左栏（`#F5F5F7`） vs 右栏（`#FFFFFF`）**：两栏依靠 `#F5F5F7` 与 `#FFFFFF` 的微妙冷暖明度差自然分区。
- **灰底放白卡（加轻阴影），白底放灰卡（不加阴影）**：
  - 在 `#F5F5F7` 左栏中，当前选中的 Bot / 项目垫一块 **`#FFFFFF` 白色浮起滑块卡**（圆角 `12px`，阴影 `0 1px 2px rgba(0,0,0,.04), 0 6px 18px rgba(0,0,0,.05)`，切换时以 `--ease-glide` 平滑滑移）；
  - 在 `#FFFFFF` 右侧对话舞台中，用户消息胶囊、单行 MCP 工具折叠卡与底部输入框统一使用 **`#F5F5F7` 浅灰底且不加阴影**；输入框聚焦时仅变为单层 `2px` `#0071E3` 蓝边（`border-color: #0071E3; box-shadow: 0 0 0 1px #0071E3`），**绝不加弥散外光晕**。

### 2.2 灰阶文字与唯一强调色
- **绝不用纯黑 `#000` 写字**：主文字 `#1D1D1F`、次要 `#6E6E73`、说明/占位 `#86868B`（深底对应 `#F5F5F7` / `#A1A1A6` / `#86868B`）。
- **唯一强调蓝 `#0071E3`**：仅用于每个视图唯一的胶囊主行动按钮（如「发送」「生成配对码」）、选中态 `inset 0 0 0 2px #0071E3` 描边与键盘焦点环。次要跳转统一使用 `#0066CC` 文字链接配 CSS 边框绘制的右尖角 `›`（如 `查看日志 ›`）。
- **正常不标圆点，只标异常（Zero-Noise Status）**：
  - 在线且空闲的 Bot **不显示绿点**，列表保持极度洁净；
  - 仅在 **活跃推理中** 显示实时浅蓝胶囊（`rgba(0,113,227,.08)` 底 + `#0058B0` 字 + `6px` 蓝点），在 **锁定/重连** 时标橙（`#B64400` / `#FFF4E5`），在 **`verifyExecutable` 探活失败** 时标红（`#D70015` / `#FFF0F1`）。

---

## 3. 排版与双色标题（Apple & CJK Typography）

1. **双色标题（Two-Tone Heading）**：区块或空状态标题前半句用 `#1D1D1F` 说清「是什么」，后半句紧跟 `#6E6E73` 说清「为什么」（例如：**`前端开发助手。`** `已连接 sant-ops 与微信、DevTailor。`）。
2. **CJK 排版铁律**：
   - 中文环境下所有标题与正文 `letter-spacing: 0`（负字距仅用于纯英文 Display）；
   - 标题启用 `word-break: keep-all; text-wrap: balance`，防止句末标点或单字落单；
   - 全局强制 `font-feature-settings: "calt" 0 !important` 阻止 `Inter` 将 `5x5` 替换为乘号；所有耗时（`42ms`）、配对码倒计时（`04:59`）启用 `tabular-nums`。

---

## 4. 电脑端五屏双栏骨架与主角组件（`1248 × 820` · OpenPencil v0.6.1 定版）

> **端形态定位**：纯电脑端桌面 App（不做手机 App，微信/钉钉/飞书即随身遥控器），采用严格双栏骨架（左 `252px` `#F5F5F7` 侧栏 + 右侧主舞台，严禁改成三栏分屏）。全界面严守 `4px/8px` 间距网格与 `4px` 倍数行高基线（仅小图标与胶囊允许 Fluent 2 `2px/6px` 光学微调）。

1. **主角定义（One Signature Visual）**：
   - 对话页的主角是 **「灵动岛式原地生长的实时思考与异步蜂群工具流胶囊」** —— 发送后状态胶囊从紧凑单行平滑展开（`grid-template-rows: 0fr -> 1fr`，曲线 `--ease-apple: cubic-bezier(.32,.72,0,1)`），按真实时钟推进阶段，完成后轻亮收拢为一行干净的摘要，绝不刷屏。
2. **左栏：`252px` `#F5F5F7` 纯粹组织导航 + 左下角单项目切换器 + 右键专属菜单（严禁放顶部全局 `[对话 | 配置]` 分段开关）**：
   - **统一双垂直阅读轴**：侧栏外框内边距 `py: 16px, px: 12px`，统一锁定内内容左轴 `x=24px` 与右轴 `x=228px`，左下角项目切换器底边（`16px`）与右侧白底板/输入框/四象限画布底边严格齐平。
   - **顶层 L0 视图入口**：窗口红绿灯 + `⌘K` 下方直接放置两个人类老板视角常驻入口：**`待我处理`**（跨团队拍板/验收收件箱）与 **`我的一天`**（个人与项目统一轻清单，可切只读自动四象限）。
   - **三层缩进汇报树**：分割线下方为 **`L1 · 领导人`** → **`L2 / L3 · 专职团队`**（L3 员工通过 `1.5px` 左侧竖向引导线与缩进挂载，零节点丢失）。
   - **左下角单项目切换器（Workspace Switcher）**：固定置于侧栏最底部（`h: 48px`，带 `⌃⌄` 上下切换箭头，点击向上展开切换项目），**绝不放在侧栏顶部**；单次仅激活一个隔离项目，项目间上下文/黑板/任务 100% 物理隔离。
   - **鼠标右键编辑单体 Agent（`onContextMenu` + 悬停 `⋯`）**：原地弹出仅归属该 Agent 的浮动上下文菜单（重命名、模型框架、绑定专属渠道、调整汇报上级、删除）。
3. **电脑端核心五屏分工**：
   - **Screen 01 · 主工作台（对话舞台）**：居中 `max-width: 740px` 纯白舞台，异步蜂群派单（`create_team_task`）与邮箱回报（`teammate_message`）以紧凑单行胶囊融入连续消息流（已彻底下线同步阻塞的 `collaborate_with_bot`）；底部 `#F5F5F7` 输入框顶部内嵌**「引导目录多选胶囊栏」**（同项目增减目录绝不重置会话记忆）。
   - **Screen 02 · 待我处理（纯正 Gmail 桌面排版 · 零卡片嵌套）**：右侧采用 `#F5F5F7` 外框 + 顶部搜索胶囊（`h: 40px`）+ 单张白色圆角大底板（`rounded: 18px`）；内部依次为 `48px` 工具栏、`48px` 经典下划线分类 Tab（主要 / 待拍板 / 待验收 / 已归档）与 `48px` 纯扁平通栏单行列表（工具栏复选框、Tab 图标、行复选框严格 `x=24px` 共轴，严禁行内卡片嵌套或 `[L1]`/`[待拍板]` 小标签框堆砌，悬停行右侧直接出现归档/已读/稍后图标）。
   - **Screen 02b · 邮件详情与原地回复（双栏原地钻入态）**：点击列表行在同一张白色圆角主底板内原地切换详情（绝不三栏分屏）；正文采用干净纯文本段落（严禁正文内嵌套灰色对比框）；底部回复框应用 **Atlassian 光学外探（Bleed）**——蓝边外框向左/右各外探 `16px`，确保输入文字左缘与上方标题/发件人/正文严格落在同一条垂直阅读轴（`x=80px`）上，回复即自动唤醒对应 Bot 并默认归档。
   - **Screen 03 · 我的一天（微软 To Do 主流轻卡片 · 本地零外部依赖）**：顶部「添加任务」`+` 图标与下方轻卡片（`~64–68px` 高、空心勾选圆、星标）严格中轴共线；底部设可折叠「已完成」区与「昨日建议」入口；**个人日常（`scope: personal`）采用 `.editorial` 暖纸白 `#FAF9F5` 跨项目常驻且对 L2/L3 员工 100% 隔离**，项目日常采用冷灰底色与所属项目徽标区分，不依赖外部 `dida`/滴答清单。
   - **Screen 04 · 自动四象限（只读十字无框极简画布）**：从「我的一天」顶栏分段切换进入，单张纯白画布内仅以 `1px #E8E8ED` 十字细线划分四区（重要且紧急 / 重要不紧急 / 已委派给 AI / 不急·稍后处理），采用扁平轻条目投影展示（严禁四个重灰底套白卡的嵌套设计）。
4. **弹窗（Modal · `560px` 宽 · `22px` 圆角 · `30px` 内边距）**：
   - 承载微信扫码、钉钉 Stream、飞书长连接、DevTailor `dt://` 配对码与新建 Bot；
   - 左上标题 `24px / 600`，**右上关闭钮为无底色无描边的纯线性 `×`**；
   - 帮助说明**只写一句话**（打开哪里、扫什么/粘什么），复制配对码后文字变绿 `1.5s` 原地反馈，不叠加二次弹窗。

---

## 5. `rejected.md` 反模式红线（严禁触犯）

1. **严禁**给正常在线项画满排绿点，或把未启用项灰显摆在界面上；
2. **严禁**把品牌标志塞进圆角色块方块里（深色模式下会变成丑陋的白块黑标，必须用透明底单色 `currentColor` SVG）；
3. **严禁**在弹窗右上角画带灰底圆圈或描边的关闭按钮；
4. **严禁**在渠道绑定弹窗里塞三步教程卡片、示意图或折叠 FAQ（只留一句话 + 二维码/配对码本身）；
5. **严禁**在普通卡片列表上滥用大面积 `backdrop-filter` 毛玻璃或与内容无关的背景光雾；
7. **严禁**在侧栏顶部或主舞台顶栏放置 `[对话 | 配置]` / `[对话 | 岗位与独立渠道]` 全局模式切换分段条（会误导用户以为渠道是全局共享的；所有编辑、渠道绑定与移至部门必须通过目标 Agent 的鼠标右键菜单或该 Agent 专属头像菜单触发）。
