"""PaddleOCR 性能基准。

默认使用当前服务配置，比较线程数、检测限边、识别批大小和图像缩放。
设置 WR_BENCH_MOBILE=1 时额外测试 PP-OCRv5 mobile 模型（首次会下载模型）。

只输出耗时、字数和与基线文本的相似度，不输出书籍正文。
"""

import os
import sys
import tempfile
import time
from difflib import SequenceMatcher
from pathlib import Path

from PIL import Image
from paddleocr import PaddleOCR

OCR_OPTIONS = {
    "lang": "ch",
    "ocr_version": "PP-OCRv5",
    "device": "cpu",
    "use_doc_orientation_classify": False,
    "use_doc_unwarping": False,
    "use_textline_orientation": False,
}


def ocr_text(ocr, image_path):
    results = list(ocr.predict(str(image_path)))
    return "\n".join(
        line
        for result in results
        for line in result["rec_texts"]
    )


def run_case(name, image_path, overrides=None, scale=None):
    options = dict(OCR_OPTIONS)
    options.update(overrides or {})

    started = time.perf_counter()
    ocr = PaddleOCR(**options)
    init_seconds = time.perf_counter() - started

    target = Path(image_path)

    if scale is not None:
        image = Image.open(image_path).convert("RGB")
        resized = image.resize(
            (
                max(1, round(image.width * scale)),
                max(1, round(image.height * scale))
            ),
            Image.Resampling.LANCZOS
        )
        handle = tempfile.NamedTemporaryFile(
            suffix=".png",
            delete=False
        )
        resized.save(handle.name)
        handle.close()
        target = Path(handle.name)

    try:
        ocr_text(ocr, target)

        timings = []

        for _ in range(3):
            started = time.perf_counter()
            text = ocr_text(ocr, target)
            timings.append(time.perf_counter() - started)

        return {
            "name": name,
            "init": init_seconds,
            "min": min(timings),
            "mean": sum(timings) / len(timings),
            "text": text,
        }
    finally:
        if target != Path(image_path):
            target.unlink(missing_ok=True)


def main():
    if len(sys.argv) != 2:
        print("usage: benchmark_ocr.py <image.png>")
        return 2

    image_path = sys.argv[1]

    mobile = os.environ.get("WR_BENCH_MOBILE") == "1"

    if os.environ.get("WR_BENCH_QUICK") == "1":
        if mobile:
            cases = [
                ("baseline", {}, None),
                ("threads8", {"cpu_threads": 8}, None),
                ("mobile_det_v5rec_t8", {
                    "cpu_threads": 8,
                    "text_detection_model_name": "PP-OCRv5_mobile_det",
                    "text_recognition_model_name": "PP-OCRv5_server_rec",
                }, None),
                ("mobile_both_t8", {
                    "cpu_threads": 8,
                    "text_detection_model_name": "PP-OCRv5_mobile_det",
                    "text_recognition_model_name": "PP-OCRv5_mobile_rec",
                }, None),
            ]
        else:
            cases = [
                ("baseline", {}, None),
                ("threads8", {"cpu_threads": 8}, None),
                ("cache20_threads8", {
                    "cpu_threads": 8,
                    "mkldnn_cache_capacity": 20,
                }, None),
                ("cache50_threads8", {
                    "cpu_threads": 8,
                    "mkldnn_cache_capacity": 50,
                }, None),
            ]
    else:
        cases = [
            ("baseline", {}, None),
            ("threads8", {"cpu_threads": 8}, None),
            ("threads16", {"cpu_threads": 16}, None),
            ("threads4", {"cpu_threads": 4}, None),
            ("det_max640", {
                "text_det_limit_type": "max",
                "text_det_limit_side_len": 640,
            }, None),
            ("rec_batch12", {"text_recognition_batch_size": 12}, None),
            ("rec_batch16", {"text_recognition_batch_size": 16}, None),
            ("scale80", {}, 0.8),
            ("scale70", {}, 0.7),
            ("scale80_threads8", {"cpu_threads": 8}, 0.8),
            ("scale75_threads8", {"cpu_threads": 8}, 0.75),
        ]

        if mobile:
            cases.extend([
                ("mobile_det_v5rec_t8", {
                    "cpu_threads": 8,
                    "text_detection_model_name": "PP-OCRv5_mobile_det",
                    "text_recognition_model_name": "PP-OCRv5_server_rec",
                }, None),
                ("mobile_both_t8", {
                    "cpu_threads": 8,
                    "text_detection_model_name": "PP-OCRv5_mobile_det",
                    "text_recognition_model_name": "PP-OCRv5_mobile_rec",
                }, None),
            ])

    baseline_text = None
    rows = []

    for name, overrides, scale in cases:
        try:
            result = run_case(name, image_path, overrides, scale)
        except Exception as error:
            rows.append((name, "-", "-", "-", "-", f"ERROR {error}"))
            continue

        if baseline_text is None:
            baseline_text = result["text"]
            ratio = 1.0
        else:
            ratio = SequenceMatcher(
                None,
                baseline_text,
                result["text"],
                autojunk=False
            ).ratio()

        rows.append((
            name,
            f"{result['init']:.2f}",
            f"{result['min']:.2f}",
            f"{result['mean']:.2f}",
            str(len(result["text"])),
            f"{ratio:.4f}",
        ))

    print("case            init_s min_s mean_s chars ratio")
    for row in rows:
        print(
            f"{row[0]:<15} {row[1]:>6} {row[2]:>5} {row[3]:>6} "
            f"{row[4]:>5} {row[5]:>6}"
        )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
