"""后端翻译配置与结构化错误测试。

不访问 PaddleOCR 模型或真实模型 API：
- 用纯函数检查环境变量解析与 thinking 参数规则；
- 用真实的 openai 异常对象检查错误映射；
- 用假的 OCR / OpenAI 客户端调用 translate()，检查 HTTPException 结构。
"""

import io
import os
import pathlib
import sys
from types import SimpleNamespace

sys.path.insert(
    0,
    str(pathlib.Path(__file__).resolve().parent.parent)
)

os.environ.setdefault("WR_LOCAL_TOKEN", "a" * 64)

for name in (
    "TRANSLATION_BASE_URL",
    "TRANSLATION_MODEL",
    "TRANSLATION_TIMEOUT_SECONDS",
    "TRANSLATION_THINKING",
    "DEEPSEEK_API_KEY"
):
    os.environ.pop(name, None)

os.environ["TRANSLATION_API_KEY"] = "test-key"

import httpx2  # noqa: E402
import openai  # noqa: E402
import server  # noqa: E402

from fastapi import HTTPException  # noqa: E402
from starlette.datastructures import Headers, UploadFile  # noqa: E402


def expect_system_exit(env, label):
    try:
        server.resolve_translation_config(env)
    except SystemExit:
        return

    raise AssertionError(f"配置应当被拒绝：{label}")


# 环境变量解析：优先、回退与默认值。
config = server.resolve_translation_config({
    "TRANSLATION_API_KEY": "primary-key",
    "DEEPSEEK_API_KEY": "legacy-key"
})

assert config["api_key"] == "primary-key"
assert config["base_url"] == server.DEFAULT_BASE_URL
assert config["model"] == server.DEFAULT_MODEL
assert config["timeout"] == 30.0
assert config["max_retries"] == 0
assert config["thinking"] == "auto"
assert config["provider"] == "deepseek"
assert config["api_key_source"] == "translation"
assert config["prompt_version"] == server.TRANSLATION_PROMPT_VERSION

fallback_config = server.resolve_translation_config({
    "DEEPSEEK_API_KEY": "legacy-key"
})

assert fallback_config["api_key"] == "legacy-key"
assert fallback_config["api_key_source"] == "deepseek"

blank_primary_config = server.resolve_translation_config({
    "TRANSLATION_API_KEY": "   ",
    "DEEPSEEK_API_KEY": "legacy-key"
})

assert blank_primary_config["api_key"] == "legacy-key"
assert blank_primary_config["api_key_source"] == "deepseek"

custom_config = server.resolve_translation_config({
    "TRANSLATION_API_KEY": "custom-key",
    "TRANSLATION_BASE_URL": "https://api.example.com/v1/",
    "TRANSLATION_MODEL": "custom-model",
    "TRANSLATION_TIMEOUT_SECONDS": "12.5",
    "TRANSLATION_MAX_RETRIES": "2",
    "TRANSLATION_THINKING": "auto"
})

assert custom_config["api_key"] == "custom-key"
assert custom_config["base_url"] == "https://api.example.com/v1"
assert custom_config["model"] == "custom-model"
assert custom_config["timeout"] == 12.5
assert custom_config["max_retries"] == 2
assert custom_config["provider"] == "custom"

local_http_config = server.resolve_translation_config({
    "TRANSLATION_API_KEY": "custom-key",
    "TRANSLATION_BASE_URL": "http://127.0.0.1:11434/v1",
    "TRANSLATION_MODEL": "local-model"
})

assert local_http_config["base_url"] == "http://127.0.0.1:11434/v1"

expect_system_exit({}, "缺少 API Key")
expect_system_exit(
    {
        "DEEPSEEK_API_KEY": "legacy-key",
        "TRANSLATION_BASE_URL": "https://api.example.com/v1",
        "TRANSLATION_MODEL": "custom-model"
    },
    "旧 DeepSeek Key 不能发送到自定义服务"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_BASE_URL": "http://api.example.com/v1"
    },
    "非本机 HTTP 地址"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_BASE_URL": "not-a-url"
    },
    "非法 base URL"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_MAX_RETRIES": "-1"
    },
    "重试次数不能为负"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_MAX_RETRIES": "many"
    },
    "重试次数必须是整数"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_TIMEOUT_SECONDS": "abc"
    },
    "超时不是数字"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_TIMEOUT_SECONDS": "0"
    },
    "超时必须大于 0"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_TIMEOUT_SECONDS": "nan"
    },
    "超时必须有限"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_TIMEOUT_SECONDS": "inf"
    },
    "超时必须有限"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_THINKING": "sometimes"
    },
    "thinking 取值非法"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_BASE_URL": "   "
    },
    "base URL 不能为空"
)
expect_system_exit(
    {
        "TRANSLATION_API_KEY": "key",
        "TRANSLATION_MODEL": "   "
    },
    "模型名不能为空"
)

# thinking 参数只对 DeepSeek 默认发送，其他兼容服务默认不发送。
deepseek_options = server.translation_request_options(config)
assert deepseek_options["model"] == server.DEFAULT_MODEL
assert deepseek_options["temperature"] == 0.3
assert deepseek_options["extra_body"] == {
    "thinking": {"type": "disabled"}
}

custom_options = server.translation_request_options(custom_config)
assert custom_options["model"] == "custom-model"
assert "extra_body" not in custom_options

custom_disabled_config = server.resolve_translation_config({
    "TRANSLATION_API_KEY": "custom-key",
    "TRANSLATION_BASE_URL": "https://api.example.com/v1",
    "TRANSLATION_MODEL": "custom-model",
    "TRANSLATION_THINKING": "disabled"
})
assert server.translation_request_options(
    custom_disabled_config
)["extra_body"] == {"thinking": {"type": "disabled"}}

deepseek_default_config = server.resolve_translation_config({
    "TRANSLATION_API_KEY": "key",
    "TRANSLATION_THINKING": "default"
})
assert "extra_body" not in server.translation_request_options(
    deepseek_default_config
)

# 错误映射使用真实的 openai 异常对象。
request = httpx2.Request(
    "POST",
    "https://api.example.com/v1/chat/completions"
)


def response(status):
    return httpx2.Response(status, request=request)


ERROR_CASES = [
    (
        openai.AuthenticationError(
            "bad key test-key",
            response=response(401),
            body=None
        ),
        401,
        "translation_auth_failed",
        "翻译服务认证失败"
    ),
    (
        openai.PermissionDeniedError(
            "forbidden at https://api.example.com/v1",
            response=response(403),
            body=None
        ),
        403,
        "translation_forbidden",
        "翻译服务拒绝访问"
    ),
    (
        openai.RateLimitError(
            "rate limited",
            response=response(429),
            body=None
        ),
        429,
        "translation_rate_limited",
        "翻译服务请求过于频繁"
    ),
    (
        openai.APITimeoutError(request),
        504,
        "translation_timeout",
        "翻译服务响应超时"
    ),
    (
        openai.APIConnectionError(request=request),
        502,
        "translation_unavailable",
        "无法连接翻译服务"
    ),
    (
        openai.BadRequestError(
            "bad request",
            response=response(400),
            body=None
        ),
        400,
        "translation_request_invalid",
        "翻译服务拒绝了请求"
    ),
    (
        openai.InternalServerError(
            "provider exploded",
            response=response(500),
            body=None
        ),
        502,
        "translation_server_error",
        "翻译服务暂时不可用"
    ),
    (
        openai.APIStatusError(
            "teapot",
            response=response(418),
            body=None
        ),
        502,
        "translation_server_error",
        "翻译服务暂时不可用"
    ),
    (
        openai.APIError("plain failure", request, body=None),
        500,
        "translation_failed",
        "翻译服务异常"
    ),
    (
        RuntimeError("unexpected test-key failure"),
        500,
        "translation_failed",
        "翻译服务异常"
    )
]


def assert_error_mapping():
    for error, expected_status, expected_code, expected_message in ERROR_CASES:
        status, code, message = server.translation_error(error)

        assert status == expected_status
        assert code == expected_code
        assert expected_message in message
        assert "test-key" not in message
        assert "api.example.com" not in message


assert_error_mapping()


# translate() 端到端（假 OCR / 假客户端）检查结构化 HTTP 错误。
CURRENT_TEXT = "当前屏幕正文内容"


class FakeOCR:
    def __init__(self, texts=None, error=None):
        self.texts = [CURRENT_TEXT] if texts is None else texts
        self.error = error

    def predict(self, _path):
        if self.error:
            raise self.error

        return [{"rec_texts": self.texts}]


class FakeCompletions:
    def __init__(self, error=None, payload=None):
        self.error = error
        self.payload = payload
        self.kwargs = None

    def create(self, **kwargs):
        self.kwargs = kwargs

        if self.error:
            raise self.error

        if self.payload is not None:
            return self.payload

        message = SimpleNamespace(content="Translation.")
        choice = SimpleNamespace(message=message)
        usage = SimpleNamespace(prompt_tokens=10, completion_tokens=5)

        return SimpleNamespace(choices=[choice], usage=usage)


class FakeClient:
    def __init__(self, error=None, payload=None):
        self.completions = FakeCompletions(error, payload)
        self.chat = SimpleNamespace(completions=self.completions)


def make_file(content_type="image/png", data=None):
    return UploadFile(
        file=io.BytesIO(
            data if data is not None else b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
        ),
        filename="capture.png",
        headers=Headers({"content-type": content_type})
    )


def call_translate(**overrides):
    arguments = {
        "file": make_file(),
        "previous_source": "",
        "previous_translation": "",
        "authorization": f"Bearer {server.TOKEN}"
    }
    arguments.update(overrides)

    return server.translate(**arguments)


def expect_http_error(expected_status, expected_code, **overrides):
    try:
        call_translate(**overrides)
    except HTTPException as error:
        assert error.status_code == expected_status
        assert error.detail["code"] == expected_code
        assert isinstance(error.detail["message"], str)
        assert error.detail["message"]
        assert "test-key" not in error.detail["message"]
        return error

    raise AssertionError(f"应当抛出 {expected_status}/{expected_code}")


# 本地输入校验：保持结构化 detail。
server.ocr = FakeOCR()
server.client = FakeClient()

token_error = expect_http_error(
    401,
    "local_token_invalid",
    authorization="Bearer wrong"
)
assert token_error.detail["message"] == "本地服务访问令牌无效"

expect_http_error(
    415,
    "image_type_invalid",
    file=make_file(content_type="text/plain")
)

expect_http_error(
    413,
    "image_too_large",
    file=make_file(
        data=b"\x89PNG\r\n\x1a\n" + b"\x00" * (5 * 1024 * 1024)
    )
)

server.ocr = FakeOCR(texts=[])
expect_http_error(422, "no_text_detected")

server.ocr = FakeOCR(error=RuntimeError("OCR crashed"))
expect_http_error(500, "ocr_failed")

# 翻译异常：真实 openai 异常进入 translate() 后转换为结构化错误。
server.ocr = FakeOCR()
server.client = FakeClient(openai.RateLimitError(
    "rate limited test-key",
    response=response(429),
    body=None
))
rate_error = expect_http_error(
    429,
    "translation_rate_limited"
)
assert rate_error.detail["message"] == "翻译服务请求过于频繁，请稍后重试"

server.client = FakeClient(openai.APITimeoutError(request))
timeout_error = expect_http_error(504, "translation_timeout")
assert timeout_error.detail["message"] == "翻译服务响应超时，请稍后重试"

# 兼容服务可能省略 usage，不能因此变成裸 500。
server.client = FakeClient(payload=SimpleNamespace(
    choices=[
        SimpleNamespace(message=SimpleNamespace(content="Text."))
    ],
    usage=None
))
no_usage = call_translate()
assert no_usage["performance"]["input_tokens"] == 0
assert no_usage["performance"]["output_tokens"] == 0

# 空译文或空 choices 统一返回结构化错误。
server.client = FakeClient(payload=SimpleNamespace(
    choices=[
        SimpleNamespace(message=SimpleNamespace(content="   "))
    ],
    usage=None
))
expect_http_error(502, "translation_invalid_response")

server.client = FakeClient(payload=SimpleNamespace(
    choices=[],
    usage=None
))
expect_http_error(502, "translation_invalid_response")

# 成功路径：自定义模型配置会传入客户端，且不发送 DeepSeek thinking 参数。
original_config = server.TRANSLATION_CONFIG
server.TRANSLATION_CONFIG = custom_config

try:
    success_client = FakeClient()
    server.client = success_client
    success = call_translate()

    assert success["translation"] == "Translation."
    assert success["source"] == CURRENT_TEXT
    assert success_client.completions.kwargs["model"] == "custom-model"
    assert "extra_body" not in success_client.completions.kwargs
finally:
    server.TRANSLATION_CONFIG = original_config

print("backend translation error test OK")
