import os
import re
import time
import math
import secrets
import tempfile
import threading
from urllib.parse import urlparse

import numpy as np

from contextlib import asynccontextmanager


def require_env(name, hint):
    value = os.environ.get(name, "").strip()

    if not value:
        raise SystemExit(
            f"启动失败：缺少环境变量 {name}。\n{hint}"
        )

    return value


TOKEN = require_env(
    "WR_LOCAL_TOKEN",
    "请设置 64 位小写十六进制 Token，例如：\n"
    "  export WR_LOCAL_TOKEN=$(python -c 'import secrets; "
    "print(secrets.token_hex(32))')"
)

if not re.fullmatch(r"[a-f0-9]{64}", TOKEN):
    raise SystemExit(
        "启动失败：WR_LOCAL_TOKEN 必须是 64 位小写十六进制。"
    )

DEFAULT_BASE_URL = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-flash"
DEFAULT_TIMEOUT_SECONDS = 30
DEFAULT_MAX_RETRIES = 0
TRANSLATION_PROMPT_VERSION = 1
THINKING_MODES = {"auto", "disabled", "default"}


def is_deepseek_host(base_url):
    host = (urlparse(base_url).hostname or "").lower()

    return host == "api.deepseek.com" or host.endswith(".deepseek.com")


def resolve_translation_config(env):
    api_key = (env.get("TRANSLATION_API_KEY") or "").strip()
    api_key_source = "translation"

    if not api_key:
        api_key = (env.get("DEEPSEEK_API_KEY") or "").strip()
        api_key_source = "deepseek"

    if not api_key:
        raise SystemExit(
            "启动失败：缺少模型 API Key。\n"
            "请设置 TRANSLATION_API_KEY（兼容 DEEPSEEK_API_KEY），例如：\n"
            "  export TRANSLATION_API_KEY=<your-key>"
        )

    base_url = (
        env.get("TRANSLATION_BASE_URL") or DEFAULT_BASE_URL
    ).strip().rstrip("/")

    if not base_url:
        raise SystemExit(
            "启动失败：TRANSLATION_BASE_URL 不能为空。"
        )

    parsed_base_url = urlparse(base_url)

    if (
        parsed_base_url.scheme not in {"http", "https"} or
        not parsed_base_url.hostname
    ):
        raise SystemExit(
            "启动失败：TRANSLATION_BASE_URL 必须是 http(s) 地址。"
        )

    if (
        parsed_base_url.scheme == "http" and
        parsed_base_url.hostname.lower() not in {
            "127.0.0.1", "localhost", "::1"
        }
    ):
        raise SystemExit(
            "启动失败：非本机翻译服务必须使用 HTTPS，"
            "避免 API Key 明文传输。"
        )

    if api_key_source == "deepseek" and not is_deepseek_host(base_url):
        raise SystemExit(
            "启动失败：使用自定义翻译服务时请设置 TRANSLATION_API_KEY。"
            "不能把 DEEPSEEK_API_KEY 发送到其他服务。"
        )

    model = (
        env.get("TRANSLATION_MODEL") or DEFAULT_MODEL
    ).strip()

    if not model:
        raise SystemExit(
            "启动失败：TRANSLATION_MODEL 不能为空。"
        )

    timeout_raw = (
        env.get("TRANSLATION_TIMEOUT_SECONDS") or
        str(DEFAULT_TIMEOUT_SECONDS)
    ).strip()

    try:
        timeout = float(timeout_raw)
    except ValueError:
        raise SystemExit(
            "启动失败：TRANSLATION_TIMEOUT_SECONDS 必须是正数。"
        )

    if not math.isfinite(timeout) or timeout <= 0:
        raise SystemExit(
            "启动失败：TRANSLATION_TIMEOUT_SECONDS 必须是正数。"
        )

    retries_raw = (
        env.get("TRANSLATION_MAX_RETRIES") or
        str(DEFAULT_MAX_RETRIES)
    ).strip()

    try:
        max_retries = int(retries_raw)
    except ValueError:
        raise SystemExit(
            "启动失败：TRANSLATION_MAX_RETRIES 必须是非负整数。"
        )

    if max_retries < 0:
        raise SystemExit(
            "启动失败：TRANSLATION_MAX_RETRIES 必须是非负整数。"
        )

    thinking = (
        env.get("TRANSLATION_THINKING") or "auto"
    ).strip().lower()

    if thinking not in THINKING_MODES:
        raise SystemExit(
            "启动失败：TRANSLATION_THINKING 必须是 "
            "auto、disabled 或 default。"
        )

    provider = (
        "deepseek"
        if "deepseek" in base_url.lower() or
        "deepseek" in model.lower()
        else "custom"
    )

    return {
        "api_key": api_key,
        "base_url": base_url,
        "model": model,
        "timeout": timeout,
        "max_retries": max_retries,
        "thinking": thinking,
        "provider": provider,
        "api_key_source": api_key_source,
        "prompt_version": TRANSLATION_PROMPT_VERSION
    }


TRANSLATION_CONFIG = resolve_translation_config(os.environ)


def translation_request_options(config):
    options = {
        "model": config["model"],
        "temperature": 0.3
    }

    thinking = config["thinking"]

    if (
        thinking == "disabled" or
        (thinking == "auto" and config["provider"] == "deepseek")
    ):
        options["extra_body"] = {
            "thinking": {"type": "disabled"}
        }

    return options


ocr_threads_raw = os.environ.get("WR_OCR_THREADS", "8").strip()

if not ocr_threads_raw.isdigit() or int(ocr_threads_raw) < 1:
    raise SystemExit(
        "启动失败：WR_OCR_THREADS 必须是正整数。"
    )

OCR_THREADS = int(ocr_threads_raw)

# 环境变量校验通过后再导入重量级依赖，配置错误时可以快速退出。
from fastapi import FastAPI, UploadFile, File, Form, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from paddleocr import PaddleOCR
from openai import (
    OpenAI,
    APIError,
    APIStatusError,
    AuthenticationError,
    PermissionDeniedError,
    RateLimitError,
    APITimeoutError,
    APIConnectionError,
    BadRequestError,
    InternalServerError
)


def http_error(status, code, message):
    return HTTPException(
        status_code=status,
        detail={"code": code, "message": message}
    )


def translation_error(error):
    if isinstance(error, AuthenticationError):
        return (
            401,
            "translation_auth_failed",
            "翻译服务认证失败，请检查 API Key 配置"
        )

    if isinstance(error, PermissionDeniedError):
        return (
            403,
            "translation_forbidden",
            "翻译服务拒绝访问，请检查模型权限"
        )

    if isinstance(error, RateLimitError):
        return (
            429,
            "translation_rate_limited",
            "翻译服务请求过于频繁，请稍后重试"
        )

    if isinstance(error, APITimeoutError):
        return (
            504,
            "translation_timeout",
            "翻译服务响应超时，请稍后重试"
        )

    if isinstance(error, APIConnectionError):
        return (
            502,
            "translation_unavailable",
            "无法连接翻译服务，请检查网络或服务地址"
        )

    if isinstance(error, BadRequestError):
        return (
            400,
            "translation_request_invalid",
            "翻译服务拒绝了请求，请检查模型与输入长度"
        )

    if isinstance(error, InternalServerError):
        return (
            502,
            "translation_server_error",
            "翻译服务暂时不可用，请稍后重试"
        )

    if isinstance(error, APIStatusError):
        return (
            502,
            "translation_server_error",
            "翻译服务暂时不可用，请稍后重试"
        )

    if isinstance(error, APIError):
        return (
            500,
            "translation_failed",
            "翻译服务异常，请重试"
        )

    return (
        500,
        "translation_failed",
        "翻译服务异常，请重试"
    )

ocr = None
client = None
lock = threading.Lock()

@asynccontextmanager
async def lifespan(app):
    global ocr, client

    ocr = PaddleOCR(
        lang="ch",
        ocr_version="PP-OCRv5",
        device="cpu",
        cpu_threads=OCR_THREADS,
        use_doc_orientation_classify=False,
        use_doc_unwarping=False,
        use_textline_orientation=False
    )

    client = OpenAI(
        api_key=TRANSLATION_CONFIG["api_key"],
        base_url=TRANSLATION_CONFIG["base_url"],
        timeout=TRANSLATION_CONFIG["timeout"],
        max_retries=TRANSLATION_CONFIG["max_retries"]
    )

    # 预热 OCR，避免首次用户请求承担推理初始化开销。
    warmup = np.full((64, 256, 3), 255, dtype=np.uint8)
    list(ocr.predict(warmup))

    print("OCR and translation service ready")
    yield

app = FastAPI(lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://weread.qq.com"],
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type"]
)

OVERLAP_IGNORED_CHARS = set(
    " \t\r\n"
    "，。！？；：、,.!?;:…—·"
    "“”‘’\"'"
    "（）()《》<>【】[]"
)


def normalize_for_overlap(text):
    chars = []
    positions = []

    for index, char in enumerate(text):
        if char in OVERLAP_IGNORED_CHARS:
            continue

        chars.append(char)
        positions.append(index)

    return ("".join(chars), positions)


SENTENCE_END_CHARS = "。！？.!?…"
CLOSING_CHARS = "”’」』】）》"


def ends_sentence(text):
    stripped = text.rstrip().rstrip(CLOSING_CHARS)
    return bool(stripped) and stripped[-1] in SENTENCE_END_CHARS


def trim_context_overlap(
    previous,
    current,
    min_chars=12,
    max_chars=1200
):
    if not previous or not current:
        return (current, 0)

    # 上一屏在句子中间被截断时，不裁剪当前屏：
    # 当前屏头部包含补全部分，需要交给模型结合上下文完成。
    if not ends_sentence(previous):
        return (current, 0)

    previous_normalized, _ = normalize_for_overlap(previous)
    current_normalized, positions = normalize_for_overlap(current)
    limit = min(
        len(previous_normalized),
        len(current_normalized),
        max_chars
    )

    for length in range(limit, min_chars - 1, -1):
        if previous_normalized[-length:] != current_normalized[:length]:
            continue

        end_index = positions[length - 1]
        trimmed = current[end_index + 1:].lstrip(
            " \t\r\n，。！？；：、,.!?;:…—·"
        )

        if not trimmed:
            return (current, 0)

        return (trimmed, length)

    # 截图边界可能切在半行，OCR 结果存在少量差异。
    # 用模糊匹配寻找“上一屏尾部 / 当前屏头部”的最长公共块。
    from difflib import SequenceMatcher

    previous_tail = previous_normalized[-max_chars:]
    current_head = current_normalized[:max_chars]
    matcher = SequenceMatcher(
        None,
        previous_tail,
        current_head,
        autojunk=False
    )
    block = matcher.find_longest_match(
        0,
        len(previous_tail),
        0,
        len(current_head)
    )

    if (
        block.size >= min_chars and
        block.b <= 4 and
        block.a + block.size >= len(previous_tail) - 40
    ):
        trim_length = block.b + block.size

        if trim_length < len(positions):
            end_index = positions[trim_length - 1]
            trimmed = current[end_index + 1:].lstrip(
                " \t\r\n，。！？；：、,.!?;:…—·"
            )

            if trimmed:
                return (trimmed, trim_length)

    return (current, 0)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "ocr": "PP-OCRv5",
        "ocr_threads": OCR_THREADS,
        "translator": TRANSLATION_CONFIG["model"],
        "provider": TRANSLATION_CONFIG["provider"],
        "thinking": TRANSLATION_CONFIG["thinking"],
        "prompt_version": TRANSLATION_CONFIG["prompt_version"],
        "max_retries": TRANSLATION_CONFIG["max_retries"]
    }

@app.post("/translate")
def translate(
    file: UploadFile = File(...),
    previous_source: str = Form(""),
    previous_translation: str = Form(""),
    authorization: str = Header(default="")
):
    if not secrets.compare_digest(
        authorization.encode("utf-8", "surrogatepass"),
        f"Bearer {TOKEN}".encode()
    ):
        raise http_error(
            401,
            "local_token_invalid",
            "本地服务访问令牌无效"
        )

    if file.content_type != "image/png":
        raise http_error(
            415,
            "image_type_invalid",
            "需要 PNG 图像"
        )

    data = file.file.read(5 * 1024 * 1024 + 1)

    if len(data) > 5 * 1024 * 1024:
        raise http_error(
            413,
            "image_too_large",
            "图像过大（上限约 5MB）"
        )

    with tempfile.NamedTemporaryFile(suffix=".png") as tmp:
        tmp.write(data)
        tmp.flush()

        start = time.perf_counter()

        try:
            with lock:
                results = list(ocr.predict(tmp.name))
        except Exception as error:
            print(f"OCR failed: {type(error).__name__}")
            raise http_error(
                500,
                "ocr_failed",
                "OCR 识别失败，请重试"
            ) from error

        text = "\n".join(
            line
            for result in results
            for line in result["rec_texts"]
        )

        ocr_time = time.perf_counter() - start

    if not text.strip():
        raise http_error(
            422,
            "no_text_detected",
            "未识别到文字，请确认正文可见"
        )

    max_context_chars = 6000
    previous_source = previous_source.strip()[:max_context_chars]
    previous_translation = previous_translation.strip()[:max_context_chars]
    context_used = bool(previous_source or previous_translation)

    # 跨屏重叠部分已经由上一屏翻译覆盖，避免模型重复输出。
    text, overlap_chars = trim_context_overlap(previous_source, text)

    user_parts = []

    if previous_source:
        user_parts.append(
            "Previous screen OCR (context only):\n"
            f"<previous_ocr>\n{previous_source}\n</previous_ocr>"
        )

    if previous_translation:
        user_parts.append(
            "Previous screen translation (context only):\n"
            f"<previous_translation>\n{previous_translation}\n"
            "</previous_translation>"
        )

    user_parts.append(
        "Current screen OCR (translate this):\n"
        f"<current_ocr>\n{text}\n</current_ocr>"
    )

    start = time.perf_counter()

    try:
        response = client.chat.completions.create(
            **translation_request_options(TRANSLATION_CONFIG),
            messages=[
                {
                    "role": "system",
                    "content": (
                        "You are a professional Chinese-to-English "
                        "literary translator working on consecutive "
                        "screens of a book. Translate only the Current "
                        "screen OCR into natural, fluent English. "
                        "Preserve meaning, tone, names and references, "
                        "and restore paragraphs. "
                        "If the previous screen ended mid-sentence, begin "
                        "by completing that sentence using the current OCR, "
                        "then continue with the new content. "
                        "If exact overlap was removed, the Current screen OCR "
                        "starts after the already-translated part. "
                        "The current OCR may still begin or end mid-sentence. "
                        "Use the previous screen material only for "
                        "continuity and terminology. Do not repeat content "
                        "already covered by the previous translation. "
                        "Do not invent missing content or fabricate an "
                        "ending for truncated text. "
                        "Output only the English translation of the current screen."
                    )
                },
                {
                    "role": "user",
                    "content": "\n\n".join(user_parts)
                }
            ]
        )
    except Exception as error:
        status, code, message = translation_error(error)
        error_status = getattr(error, "status_code", "n/a")
        print(
            f"Translation failed: {type(error).__name__} "
            f"(provider_status={error_status}, code={code})"
        )
        raise http_error(status, code, message) from error

    translation_time = time.perf_counter() - start

    try:
        translation_text = response.choices[0].message.content
    except (AttributeError, IndexError, TypeError):
        translation_text = None

    if not isinstance(translation_text, str) or not translation_text.strip():
        raise http_error(
            502,
            "translation_invalid_response",
            "翻译服务返回了空结果，请稍后重试"
        )

    usage = getattr(response, "usage", None)
    input_tokens = getattr(usage, "prompt_tokens", 0) or 0
    output_tokens = getattr(usage, "completion_tokens", 0) or 0

    return {
        "source": text,
        "translation": translation_text,
        "context_used": context_used,
        "context_trimmed_chars": overlap_chars,
        "performance": {
            "ocr_seconds": round(ocr_time, 3),
            "translation_seconds": round(translation_time, 3),
            "total_seconds": round(
                ocr_time + translation_time, 3
            ),
            "input_tokens": input_tokens,
            "output_tokens": output_tokens
        }
    }
