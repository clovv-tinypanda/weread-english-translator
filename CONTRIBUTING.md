# 贡献指南

感谢你愿意改进 WeRead English Translator。提交前请先阅读
[README.md](README.md) 和 [PRIVACY.md](PRIVACY.md)。

本项目是个人使用的 PoC / MVP，优先保持范围小、可验证、可回退。
不在当前范围内的大功能（移动端、双页模式、整本书批量翻译、云端 OCR）
请先开 Issue 讨论，不要直接提交大规模重构。

## 开发环境

- Fedora KDE 是当前主要验证环境；Linux 为优先平台。
- Python 3.12 + uv + `.venv`
- Node.js 20+（仅测试）
- 项目专用 Playwright Chromium，不操作日常 Chrome

### 后端

```bash
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install -r requirements.txt
```

### 扩展测试

```bash
npm install
PLAYWRIGHT_BROWSERS_PATH=.playwright-browsers npx playwright install chromium
```

测试浏览器使用独立持久化目录 `.playwright-profile/`：

```bash
npm run browser
npm run browser:check
```

`npm run browser` 用于登录微信读书和人工验证，不会操作日常 Chrome。

## 测试

提交前至少运行：

```bash
PYTHONWARNINGS=ignore .venv/bin/python tools/test_translate_errors.py
PYTHONWARNINGS=ignore .venv/bin/python tools/test_translate_context.py
npm run regression
```

默认回归使用本地 mock 翻译服务，不需要 API Key，预期 `18/18`。
真实站点回归需要测试浏览器已登录微信读书：

```bash
WR_TEST_TARGET=weread \
WR_READER_URL='<阅读页 URL>' \
npm run regression
```

真实后端 E2E 可选，需要有效的模型 API Key：

```bash
# 终端 A
./tools/start-backend.sh

# 终端 B
WR_USE_REAL_BACKEND=1 \
WR_LOCAL_TOKEN="$(cat .test-artifacts/local-token.txt)" \
WR_TEST_TARGET=weread \
WR_READER_URL='<阅读页 URL>' \
npm run regression
```

自动化测试会启动 Chromium，并可能使用 `--auto-select-tab-capture-source-by-title`
仅用于测试浏览器的自动选页。正式扩展仍要求用户主动授权当前标签页。

连续翻译测试只点击“连”，由扩展自动滚动；不要在翻译期间手动翻页或滚动。

## 代码约定

- 代码命名使用英文；讨论、文档和提交说明可以使用中文。
- 修改前先读实际源码和项目文档，先定位根因再改代码。
- 优先复用已验证的实现；不要擅自更换技术栈或引入不必要的依赖。
- 保持扩展、后端和翻译服务解耦。
- 不关闭浏览器安全机制，不修改或绕过微信读书 CSP/DRM/访问控制。
- 只处理用户主动授权且当前可见的正文；不要添加批量抓取整本书的能力。
- 不把书籍截图、正文、Token 或 API Key 写入仓库、日志或测试报告。
- 新增用户可见行为时，同步更新 README、PRIVACY/SECURITY（如涉及数据流）
  和 CHANGELOG。

## 安全与隐私

- API Key 只通过后端环境变量或启动脚本交互输入提供。
- 本地 Token 必须为 64 位小写十六进制。
- 自定义模型服务地址必须使用 HTTPS；仅本机地址允许 HTTP。
- 不要把 `.test-artifacts/`、`.playwright-profile/`、`.env`、真实截图或
  任何密钥提交到 Git。
- 发现安全问题时不要公开提交 Issue，按 [SECURITY.md](SECURITY.md) 私下报告。

## Pull Request

请尽量保持一个 PR 只解决一个问题，并在描述中包含：

- 问题现象和根因
- 修改范围
- 已运行的测试和结果
- 对隐私、安全或兼容性的影响
- 如涉及 UI，提供脱敏截图或文字说明，不要包含真实书籍内容

提交前检查：

```bash
git status
git diff --check
```

按路径添加文件，避免把未跟踪的临时文件、浏览器 Profile 或测试截图加入提交。

## 许可证

通过提交贡献，你同意贡献内容按本项目的 [MIT License](LICENSE) 授权。
