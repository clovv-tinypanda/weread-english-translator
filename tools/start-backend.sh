#!/usr/bin/env bash
# 启动本地翻译后端。
# 模型 API Key 只从当前环境变量或交互式输入获取，不写入磁盘。
# 本地访问 Token 写入 .test-artifacts/local-token.txt（已 gitignore），
# 供测试浏览器和回归脚本复用。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

source .venv/bin/activate

TOKEN_FILE="$ROOT/.test-artifacts/local-token.txt"
mkdir -p "$ROOT/.test-artifacts"

if [ ! -s "$TOKEN_FILE" ]; then
    umask 077
    python -c 'import secrets; print(secrets.token_hex(32))' > "$TOKEN_FILE"
fi

export WR_LOCAL_TOKEN="$(cat "$TOKEN_FILE")"

if [ -z "${TRANSLATION_API_KEY:-}" ]; then
    if [ -n "${DEEPSEEK_API_KEY:-}" ]; then
        # 交给 server.py 判断：旧变量只允许用于默认 DeepSeek 服务。
        echo "使用 DEEPSEEK_API_KEY；自定义翻译服务请设置 TRANSLATION_API_KEY。" >&2
    elif [ ! -t 0 ]; then
        echo "模型 API Key 未设置，且当前不是交互式终端。" >&2
        echo "请先 export TRANSLATION_API_KEY 或在终端中运行本脚本。" >&2
        exit 1
    else
        read -rsp "模型 API Key: " TRANSLATION_API_KEY
        echo
        export TRANSLATION_API_KEY
    fi
fi

exec uvicorn server:app --host 127.0.0.1 --port 8765
