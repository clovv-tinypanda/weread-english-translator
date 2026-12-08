"""后端跨屏上下文提示词测试。

不访问 PaddleOCR 模型或模型服务 API：用假的 OCR / OpenAI 客户端
直接调用 translate()，检查提示词构造与 context_used 返回值。
"""

import io
import os
import pathlib
import sys

sys.path.insert(
    0,
    str(pathlib.Path(__file__).resolve().parent.parent)
)

os.environ.setdefault("WR_LOCAL_TOKEN", "a" * 64)
os.environ.setdefault("TRANSLATION_API_KEY", "test-key")

import server  # noqa: E402
from starlette.datastructures import Headers, UploadFile  # noqa: E402

CURRENT_TEXT = "当前屏幕正文内容"


class FakeOCR:
    def predict(self, _path):
        return [{"rec_texts": [CURRENT_TEXT]}]


class FakeCompletions:
    def __init__(self):
        self.messages = None

    def create(self, **kwargs):
        self.messages = kwargs["messages"]

        class Message:
            content = "Current screen translation."

        class Choice:
            message = Message()

        class Usage:
            prompt_tokens = 10
            completion_tokens = 5

        class Response:
            choices = [Choice()]
            usage = Usage()

        return Response()


class FakeClient:
    def __init__(self):
        self.chat = type(
            "Chat",
            (),
            {"completions": FakeCompletions()}
        )()


def make_file():
    return UploadFile(
        file=io.BytesIO(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64),
        filename="capture.png",
        headers=Headers({"content-type": "image/png"})
    )


server.ocr = FakeOCR()
server.client = FakeClient()
authorization = f"Bearer {server.TOKEN}"

PREVIOUS_OVERLAP = (
    "这是上一屏的合成内容。第二句用于测试重叠裁剪。"
    "最后一句继续提供上下文信息。"
)
CURRENT_WITH_OVERLAP = (
    "最后一句继续提供上下文信息。\n\n"
    "这是当前屏新增的合成内容。"
)

trimmed, trimmed_chars = server.trim_context_overlap(
    PREVIOUS_OVERLAP,
    CURRENT_WITH_OVERLAP
)

assert trimmed_chars > 0
assert trimmed.startswith("这是当前屏新增的合成内容")

unchanged, no_overlap_chars = server.trim_context_overlap(
    "完全不同的上一屏内容",
    "新的正文从这里开始"
)

assert no_overlap_chars == 0
assert unchanged == "新的正文从这里开始"

_, short_overlap_chars = server.trim_context_overlap(
    "这是上一屏的结尾",
    "结尾之后是新的内容"
)

assert short_overlap_chars == 0

duplicate_text = "重复内容" * 10
duplicate, duplicate_chars = server.trim_context_overlap(
    duplicate_text,
    duplicate_text
)

assert duplicate_chars == 0
assert duplicate == duplicate_text

fuzzy_previous = (
    "这是上一屏的合成内容。第二句用于测试重叠裁剪。"
    "最后一句继续提供上下文信息。"
)
fuzzy_current = (
    "最后一句继续提供上下文信。\n\n"
    "这是新的合成正文。"
)
fuzzy_trimmed, fuzzy_chars = server.trim_context_overlap(
    fuzzy_previous,
    fuzzy_current
)

assert fuzzy_chars > 0
assert "这是新的合成正文" in fuzzy_trimmed

midsentence_previous = "这句话还没有结束，因为上一屏在这里被截"
midsentence_current = (
    "这句话还没有结束，因为上一屏在这里被截断。"
    "新的正文内容。"
)
midsentence_result, midsentence_chars = server.trim_context_overlap(
    midsentence_previous,
    midsentence_current
)

assert midsentence_chars == 0
assert midsentence_result == midsentence_current
assert server.ends_sentence("这句话已经结束。")
assert server.ends_sentence("这句话也结束了！”")
assert not server.ends_sentence(midsentence_previous)

with_context = server.translate(
    file=make_file(),
    previous_source="上一屏原文",
    previous_translation="Previous screen translation.",
    authorization=authorization
)

assert with_context["context_used"] is True
assert with_context["context_trimmed_chars"] == 0
assert with_context["source"] == CURRENT_TEXT
assert with_context["translation"] == "Current screen translation."

user_message = server.client.chat.completions.messages[1]["content"]

assert "上一屏原文" in user_message
assert "Previous screen translation." in user_message
assert CURRENT_TEXT in user_message
assert "<previous_ocr>" in user_message
assert "<current_ocr>" in user_message
assert "ended mid-sentence" in \
    server.client.chat.completions.messages[0]["content"]

without_context = server.translate(
    file=make_file(),
    previous_source="",
    previous_translation="",
    authorization=authorization
)

assert without_context["context_used"] is False
assert "Previous screen OCR" not in (
    server.client.chat.completions.messages[1]["content"]
)

long_context = server.translate(
    file=make_file(),
    previous_source="上" * 10000,
    previous_translation="",
    authorization=authorization
)

assert long_context["context_used"] is True
assert server.client.chat.completions.messages[1]["content"].count("上") <= 6000


class OverlapOCR:
    def predict(self, _path):
        return [{"rec_texts": [CURRENT_WITH_OVERLAP]}]


server.ocr = OverlapOCR()

trimmed_result = server.translate(
    file=make_file(),
    previous_source=PREVIOUS_OVERLAP,
    previous_translation="Previous overlap translation.",
    authorization=authorization
)

assert trimmed_result["context_trimmed_chars"] > 0
assert trimmed_result["source"].startswith("这是当前屏新增的合成内容")

trimmed_user_message = \
    server.client.chat.completions.messages[1]["content"]
current_section = trimmed_user_message.split("<current_ocr>")[1]

assert "最后一句继续提供上下文信息" not in current_section
assert "这是当前屏新增的合成内容" in current_section

print("backend context prompt test OK")
