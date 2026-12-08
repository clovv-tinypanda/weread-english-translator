# Changelog

本项目从 v0.0.13 起使用简短的版本变更记录。更早的 PoC 验证历史不包含在公开仓库。

## [0.0.17] - 2026-12-08

### Added

- 开源文档：README、MIT LICENSE、PRIVACY、SECURITY、CONTRIBUTING、CHANGELOG。
- `package.json` 增加项目描述和 MIT 许可证元数据。

### Fixed

- 自动滚动改为即时滚动并验证到达目标，避免页面级平滑滚动动画在下一屏翻译期间继续移动。
- 接近本章末尾时仍按“已到本章末”处理。

### Verified

- fixture 回归 18/18。
- 真实站点回归 7/7（mock 后端）。
- 真实后端连续翻译 8 屏通过（不手动翻页）。

## [0.0.16] - 2026-12-08

### Added

- 连续翻译遇到一次性外部滚动时，丢弃旧译文、重新定位并重试一次。
- 持续滚动时停止并提示；换章时停止，不追到新章节。
- fixture 新增外部滚动自动重试测试。

## [0.0.15] - 2026-12-08

### Fixed

- 顶部栏自动收起/显示不再被误判为阅读位置变化。
- 位置校验改为比较未裁剪的正文元素矩形、元素身份和容器滚动位置。

### Added

- 位置校验失败时输出具体条件与前后几何值。
- fixture 新增顶部栏变化测试。

## [0.0.14] - 2026-12-08

### Security

- 自定义 `TRANSLATION_BASE_URL` 时禁止回退 `DEEPSEEK_API_KEY`。
- 非本机 HTTP 翻译地址拒绝启动。
- `start-backend.sh` 不再复制旧 API Key 变量。

### Added

- `TRANSLATION_MAX_RETRIES`，默认 0。
- 翻译响应空结果、缺少 choices 或 usage 的结构化处理。
- 缓存键加入模型、provider、thinking、提示词版本；缓存前缀升级为 `wr-cache-v2:`。
- 屏幕共享拒绝/取消/来源错误的中文提示。

## [0.0.13] - 2026-12-08

### Added

- 可配置 OpenAI 兼容模型服务：
  `TRANSLATION_API_KEY`、`TRANSLATION_BASE_URL`、`TRANSLATION_MODEL`、
  `TRANSLATION_TIMEOUT_SECONDS`、`TRANSLATION_THINKING`。
- `/health` 动态返回当前模型和 provider。
- 结构化翻译错误 `detail: {code, message}`；扩展读取后端可读消息。
- fixture 后端错误注入测试。

## Earlier versions

- v0.0.12：扩展设置页面（Token、健康检查、缓存、主题、共享会话时长）。
- v0.0.11：图像捕获授权体验优化，手动共享会话复用与停止共享。
- v0.0.10：深色模式覆盖层。
- v0.0.9：本地译文缓存。
- v0.0.8：自动滚动连续翻译。
- v0.0.7：跨屏上下文衔接与重复文本抑制。
- v0.0.5–v0.0.6：正文定位、窗口变化、Token/图像大小/环境变量等修复。
