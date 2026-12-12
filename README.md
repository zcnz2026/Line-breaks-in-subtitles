# 字幕断行工作台（独立桌面软件 + CLI）

独立的多语种视频字幕断行与分屏桌面软件，内置 **38+ 语种标尺规格**、**句法形态与实证语料引擎**、**智能置信度省流路由 + 闭环硬规则校验**，并支持 **Google OAuth 2.0 云端表格直连** 与 **Gemini 动态模型列表拉取 + 付费/免费双轨 API 密钥池**。

## 一、安装与验证

```bash
npm install
npm run typecheck
npm test
```

## 二、桌面软件工作台启动与打包

```bash
# 开发调试模式（Vite 热更新 + 本地安全桥接服务）
npm run dev

# 本地应用窗口启动（构建前端并以独立窗口启动）
npm start

# 原生 Electron 桌面窗口启动
npm run electron:start

# 打包 Windows 安装包与绿色免安装便携版 (.exe -> release/)
npm run dist:win
```

### 核心特性
- **单表精修 & 总表批量并发**：支持读取 Google 表格链接或导入本地 `.xlsx` / `.csv` / `.tsv`，交互式分屏/合并/编辑预览，一键写回原表新建 `_已断行` 工作表并同步 `L` 列核对备注，或导出标准 `.xlsx`。
- **Gemini 模型列表实时拉取**：在「配置 Gemini Key」弹窗点击 **「拉取最新模型列表」**，直接连接 Google AI Studio / Vertex AI 官方接口实时同步账号下最新可用文本生成模型。
- **付费 / 免费双轨 API 密钥池**：
  - 支持免费 `AIza...` 密钥（每日 500 次限额保护、429 冷却轮换）与已绑卡付费 `AIza...` / Vertex `AQ....` 密钥（不限额、高并发）单独或混合使用；
  - 每个密钥可一键点击切换 `🆓 免费 Key` / `💳 付费 Key` 标签，支持 **免费优先省费 · 满额自动切付费**、**付费高速优先**、**均衡轮换**、**顺序主备** 四种策略；
  - 内置 **智能置信度省流路由**，简单高置信句直走本地句法引擎，仅将长难多选句路由给 AI，节省 50% 以上免费额度，并通过闭环硬规则校验杜绝悬尾虚词与超尺违例。

## 三、命令行（CLI）使用

```bash
# 离线句法与语料确定性引擎
npm run break -- "C:\path\to\subtitle.csv" --lang es --col G

# 开启 Gemini AI 语义断行
npm run break -- "C:\path\to\subtitle.xlsx" --lang es --col G --ai --model gemini-3.8-flash
```
