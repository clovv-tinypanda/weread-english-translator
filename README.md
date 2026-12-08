# WeRead English Translator

本项目将微信读书网页版当前可见的中文正文翻译为英文，并覆盖在原阅读区域，提供沉浸式英文阅读体验。

> **非官方项目**：本项目与微信读书、腾讯无关联。
>
> 英文内容是模型根据中文正文生成的**重译版本**，不是书籍的英文原版。
> 请遵守微信读书的服务条款和版权要求，仅处理你有权访问且主动授权的内容；
> 不要使用本项目批量获取、保存或分发书籍正文或译文。

简体中文 | [English summary](#english-summary)

## 项目背景

学习一门语言，除了主动练习，更重要的是建立一个能够长期沉浸其中的语言环境。作为一名英语学习者和微信读书的长期用户，我希望在保持日常阅读习惯的同时，将英语学习自然融入阅读过程。然而，英文原版书籍在资源丰富度、获取成本和阅读体验等方面，并不总能满足我的需求。

微信读书拥有丰富的中文书籍资源和成熟的阅读体验，并提供了英译中的功能。这让我产生了一个想法：为什么不反过来，将中文书籍翻译成英文进行阅读？

随着 OCR 技术和 AI 大语言模型的发展，这个想法具备了实现的可能性。于是，本项目WeRead English Translator诞生了，通过浏览器扩展、本地 OCR 和 AI 翻译，将微信读书中的中文内容转换为英文，在尽可能保留原有阅读体验的基础上，构建一个低成本、可持续的英文阅读环境。

本项目并非旨在替代英文原版书籍，而是希望打破语言对阅读资源的限制，让英语学习者能够将自己感兴趣的中文书籍转化为英文阅读材料，让语言学习自然融入日常阅读，让知识获取与语言学习同步发生。

让英语不再只是学习的对象，而是获取知识、认识世界的工具。

Don't just learn English. Learn through English.

## 功能

- 单屏“译”：将当前可见中文正文覆盖为英文。
- 连续“连”：一次授权后自动滚动，逐屏翻译，适合连续阅读。
- 跨屏上下文：利用上一屏的 OCR 和译文改善衔接，减少重复。
- 本地译文缓存：同一位置再次阅读时跳过截图、OCR 和翻译。
- 深色模式适配：根据阅读页背景自动选择覆盖层配色。
- 可配置模型服务：默认 DeepSeek，也支持其他 OpenAI 兼容接口。
- 本地 FastAPI 服务：后端只监听 `127.0.0.1`，API Key 不进入浏览器扩展。
- 设置页：Token、连接检查、缓存清理、覆盖层主题、共享会话时长。

## 当前状态

- 版本：`v0.0.17`
- 定位：个人使用的 PoC / MVP，已可作为日常阅读工具使用
- 已验证环境：Fedora KDE、桌面 Chromium、单页滚动阅读模式
- 自动回归：fixture `18/18`，真实站点 `7/7`（mock 后端）
- 真实后端连续翻译：不手动翻页时可连续完成 8 屏
- 尚未验证：移动端、双页模式、整本书批量翻译、所有第三方模型服务
- 自定义 provider 示例需要自行验证；自动回归主要使用 mock 后端和默认 DeepSeek 配置

## 运行要求

- 桌面版 Chrome / Chromium
- Python 3.12
- [uv](https://github.com/astral-sh/uv)
- 一个可用的模型 API Key
- 首次启动时需下载 PaddleOCR 模型（需要网络和可写的 PaddleX 缓存目录）
- Node.js 20+（仅开发与测试需要，日常使用不需要）

Linux 是当前主要开发和测试平台。macOS 可尝试直接运行；Windows 建议使用 WSL2。

## 快速开始

### 1. 获取代码

```bash
git clone https://github.com/clovv-tinypanda/weread-english-translator.git
cd weread-english-translator
```

### 2. 安装后端依赖

```bash
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install -r requirements.txt
```

Windows WSL2 同样使用上述命令。原生 Windows 的虚拟环境激活命令不同，但后端目前主要在 Linux 上验证。

### 3. 配置模型服务

默认使用 DeepSeek：

```bash
export TRANSLATION_API_KEY='<your-api-key>'
```

旧的 `DEEPSEEK_API_KEY` 仍然兼容，但只允许用于默认 DeepSeek 地址：

```bash
export DEEPSEEK_API_KEY='<your-deepseek-key>'
```

接入其他 OpenAI 兼容服务时，必须显式设置 `TRANSLATION_API_KEY`，
并同时设置地址和模型：

```bash
export TRANSLATION_API_KEY='<your-api-key>'
export TRANSLATION_BASE_URL='https://api.openai.com/v1'
export TRANSLATION_MODEL='<model-name>'
```

支持的环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `TRANSLATION_API_KEY` | — | 模型服务 API Key；自定义服务必须设置 |
| `DEEPSEEK_API_KEY` | — | 兼容旧配置；仅用于默认 DeepSeek 地址 |
| `TRANSLATION_BASE_URL` | `https://api.deepseek.com` | OpenAI 兼容服务根地址 |
| `TRANSLATION_MODEL` | `deepseek-flash` | 模型名称 |
| `TRANSLATION_TIMEOUT_SECONDS` | `30` | 单次请求超时秒数 |
| `TRANSLATION_MAX_RETRIES` | `0` | SDK 自动重试次数；0 表示不自动重试 |
| `TRANSLATION_THINKING` | `auto` | `auto` / `disabled` / `default` |
| `WR_OCR_THREADS` | `8` | PaddleOCR CPU 线程数 |
| `WR_LOCAL_TOKEN` | 启动脚本生成 | 本地服务访问 Token，64 位小写十六进制 |

安全限制：

- 自定义服务地址必须使用 HTTPS；仅 `127.0.0.1`、`localhost`、`::1` 允许 HTTP。
- 使用自定义地址时不能只依赖 `DEEPSEEK_API_KEY`，避免把 DeepSeek Key 发给第三方。
- 不要把 API Key、Token 或书籍截图写入仓库、日志或聊天记录。

### 4. 启动本地后端

```bash
./tools/start-backend.sh
```

脚本会：

- 从环境变量或交互输入读取模型 API Key，不写入项目配置；
- 生成或复用 `.test-artifacts/local-token.txt`（`600` 权限，已 gitignore）；
- 启动 `uvicorn server:app --host 127.0.0.1 --port 8765`。

确认服务：

```bash
curl http://127.0.0.1:8765/health
```

健康检查会返回 OCR、模型、provider、提示词版本和重试配置，不包含 API Key。

### 5. 加载浏览器扩展

1. 打开 `chrome://extensions`
2. 开启右上角“开发者模式”
3. 点击“加载已解压的扩展程序”
4. 选择本项目的 `extension/` 目录

扩展需要 `storage` 权限和访问 `http://127.0.0.1/*` 的权限；
不会请求访问其他网站的权限。

### 6. 配置本地 Token

1. 在终端读取启动脚本生成的 Token：

   ```bash
   cat .test-artifacts/local-token.txt
   ```

2. 打开 `chrome://extensions` → 本扩展 → 扩展选项
3. 粘贴 Token 并保存
4. 重新加载扩展或重启浏览器后，`chrome.storage.session` 会清空，需要重新粘贴

Token 必须与后端 `WR_LOCAL_TOKEN` 完全一致。不要在公开渠道分享 Token。

### 7. 使用

1. 打开微信读书网页版阅读页。
2. 点击页面右侧的“译”翻译当前屏幕。
3. 浏览器询问共享屏幕时，选择**当前微信读书标签页**，不要选择整个屏幕。
4. 点击“连”进入连续翻译；扩展会自动滚动，不要手动翻页或滚动。
5. “中”恢复中文；“停”停止连续翻译；“停止共享”可立即结束屏幕共享。

## 模型服务示例

以下只是配置示例，第三方服务的兼容性、价格和隐私政策需要自行确认：

### OpenAI

```bash
export TRANSLATION_API_KEY='<openai-key>'
export TRANSLATION_BASE_URL='https://api.openai.com/v1'
export TRANSLATION_MODEL='<model>'
```

### OpenRouter

```bash
export TRANSLATION_API_KEY='<openrouter-key>'
export TRANSLATION_BASE_URL='https://openrouter.ai/api/v1'
export TRANSLATION_MODEL='<vendor/model>'
```

### 本地 Ollama（示例）

```bash
export TRANSLATION_API_KEY='ollama'
export TRANSLATION_BASE_URL='http://127.0.0.1:11434/v1'
export TRANSLATION_MODEL='<local-model>'
```

本地 OpenAI 兼容服务仍需要一个非空 API Key 字段；具体能否使用取决于模型本身的能力。
如果服务不接受 `thinking` 参数，可设置 `TRANSLATION_THINKING=default`。

## 连续翻译注意事项

- 点击“连”后，由扩展自动滚动和翻页，**不要手动翻页、滚动或拖动滚动条**。
- 需要停止时点击“停”，需要重新开始再点击“连”。
- 如果发生一次性位置变化，扩展会丢弃旧译文并尝试重新定位一次。
- 如果页面持续被手动或外部滚动，扩展会安全停止，避免把旧译文贴到新位置。
- 顶部栏自动显隐、页面平滑滚动不会导致译文被误丢弃。

## 隐私与数据

- 截图只在你主动授权后捕获，优先在本地处理。
- PaddleOCR 在本地后端运行；只有 OCR 识别出的文本会发送到你配置的模型服务。
- 译文缓存保存在浏览器本地，最多 300 条、有效期 7 天，可在设置页清除。
- 扩展不包含账号系统、遥测、分析或广告代码。
- API Key 只保存在后端进程环境变量中；Token 保存在 `chrome.storage.session`。

完整说明见 [PRIVACY.md](PRIVACY.md)，安全问题报告见 [SECURITY.md](SECURITY.md)。

## 开发与测试

安装测试依赖：

```bash
npm install
PLAYWRIGHT_BROWSERS_PATH=.playwright-browsers npx playwright install chromium
```

后端测试：

```bash
PYTHONWARNINGS=ignore .venv/bin/python tools/test_translate_errors.py
PYTHONWARNINGS=ignore .venv/bin/python tools/test_translate_context.py
```

扩展回归：

```bash
npm run regression
```

默认使用本地合成阅读页和 mock 翻译服务，不需要登录或 API Key，预期 `18/18`。

项目专用测试浏览器：

```bash
npm run browser
npm run browser:check
```

测试浏览器使用独立持久化 Profile `.playwright-profile/`，不会操作日常 Chrome。
真实站点测试需要先在该浏览器登录微信读书：

```bash
WR_TEST_TARGET=weread \
WR_READER_URL='<阅读页 URL>' \
npm run regression
```

真实后端 + 真实阅读页完整回归：

```bash
WR_USE_REAL_BACKEND=1 \
WR_LOCAL_TOKEN="$(cat .test-artifacts/local-token.txt)" \
WR_TEST_TARGET=weread \
WR_READER_URL='<阅读页 URL>' \
npm run regression
```

测试产生的 Profile、截图、日志和 Token 文件都在 `.gitignore` 中，不要提交。

## 故障排查

| 现象 | 处理 |
|---|---|
| 无法连接本地服务 | 确认 `curl http://127.0.0.1:8765/health` 正常，端口未被占用 |
| 本地服务访问令牌无效 | 重新从 `.test-artifacts/local-token.txt` 复制 Token；扩展 Reload 后必须重新粘贴 |
| 翻译服务认证失败 | 检查后端 `TRANSLATION_API_KEY` 是否有效 |
| 翻译服务限流/超时 | 稍后重试，或调整 `TRANSLATION_TIMEOUT_SECONDS` / `TRANSLATION_MAX_RETRIES` |
| 未识别到文字 | 确认正文可见，截图时选择了当前微信读书标签页 |
| 连续翻译在翻译期间停止 | 不要手动翻页/滚动；关闭微信读书或其他扩展的自动滚动功能 |
| 扩展版本没有更新 | 在 `chrome://extensions` 重新加载扩展，并刷新阅读页 |
| 页面 DevTools 打开后暂停 | 微信读书有反调试机制；不要在阅读页打开 DevTools，使用扩展 Service Worker 控制台 |
| 缓存内容不更新 | 在扩展设置页清理缓存；切换模型后旧缓存会自动失效 |

## 项目结构

```text
extension/                 Chrome Manifest V3 扩展
server.py                  FastAPI 本地服务、OCR、翻译与错误映射
tools/                     启动脚本、OCR 基准、mock 服务、回归测试
tools/fixtures/            合成阅读页 fixture
PRIVACY.md                 隐私说明
SECURITY.md                安全报告与边界
CONTRIBUTING.md            贡献指南
CHANGELOG.md               版本变更摘要
THIRD_PARTY_NOTICES.md     第三方组件与商标说明
```

## 已知限制

- 仅支持桌面 Chromium 和微信读书单页滚动阅读模式。
- 不支持移动端、双页模式、整本书批量翻译。
- OCR 在 CPU 上运行，首次启动需要加载模型；不同书本和机器性能不同。
- 译文质量和速度取决于配置的模型；模型服务的费用和数据处理由服务商决定。
- 英文译文是重译版本，不是原版；不能替代正式出版物。
- 不绕过 DRM、访问控制、复制限制或平台反爬机制。

## 贡献

提交代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，
并遵守项目的安全与隐私约束。请不要在 Issue、日志或 PR 中提交真实 Token、API Key、
书籍截图或其他敏感内容。

## 发布前检查

- 确认 README 中的仓库地址与实际 GitHub 地址一致。
- 在 GitHub 仓库启用 Security Advisories，并确认 SECURITY.md 的联系方式可用。
- 检查 LICENSE、README、PRIVACY、SECURITY、CONTRIBUTING 和 CHANGELOG。
- 确认 `.venv/`、`node_modules/`、浏览器 Profile、测试截图、Token 和 API Key
  没有进入 Git。
- 运行 `git status` 和 `git diff --check`，按明确路径提交。
- 发布前运行一次 fixture 回归和真实站点回归，并记录结果。

## License

本项目使用 [MIT License](LICENSE)。

Copyright (c) 2026 WeRead English Translator contributors.

## English summary

WeRead English Translator is an unofficial, local-first Chrome extension and
FastAPI service that translates the visible Chinese text of the WeRead web
reader into English. Screenshots are processed locally by PaddleOCR; only the
recognized text is sent to the OpenAI-compatible model provider you configure.
It supports the desktop, single-page scrolling reader, not mobile or double-page
mode. See the Chinese sections above for setup, privacy, testing, and
limitations. Licensed under MIT.
