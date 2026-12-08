const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

// 后端上限为 5 MiB 原始 PNG。
// 5 MiB 对应的 base64 字符数约 6,990,530，这里留出余量取 6,900,000。
const MAX_IMAGE_DATA_URL_LENGTH = 6900000;

// 跨屏上下文只用于连续性参考，限制长度避免异常大请求。
const MAX_CONTEXT_CHARS = 20000;

const BACKEND_PROFILE_KEY = "wrBackendProfile";

const STATUS_MESSAGES = {
    400: "翻译请求无效，请稍后重试",
    401: "本地服务访问令牌无效",
    403: "翻译服务拒绝访问，请检查模型权限",
    413: "图像过大（上限约 5MB）",
    415: "需要 PNG 图像",
    422: "未识别到文字，请确认正文可见",
    429: "翻译服务繁忙，请稍后重试",
    500: "本地服务处理失败，请稍后重试",
    502: "翻译服务暂时不可用，请稍后重试",
    503: "翻译服务暂时不可用，请稍后重试",
    504: "翻译服务响应超时，请稍后重试"
};

async function readErrorMessage(response) {
    try {
        const body = await response.json();
        const detail = body?.detail;

        if (typeof detail === "string" && detail) {
            return detail;
        }

        if (detail && typeof detail.message === "string" &&
            detail.message) {
            return detail.message;
        }

        if (typeof body?.error?.message === "string" &&
            body.error.message) {
            return body.error.message;
        }

        if (typeof body?.error === "string" && body.error) {
            return body.error;
        }

        if (typeof body?.message === "string" && body.message) {
            return body.message;
        }
    } catch {
        // 非 JSON 错误体交给状态码兜底。
    }

    return "";
}

function fallbackStatusMessage(status) {
    return STATUS_MESSAGES[status] ||
        `本地服务请求失败（HTTP ${status}），请稍后重试`;
}

async function getBackendProfile() {
    try {
        const response = await fetch(
            "http://127.0.0.1:8765/health",
            { cache: "no-store" }
        );

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();
        const fingerprint = [
            data.translator || "unknown",
            data.provider || "unknown",
            data.thinking || "unknown",
            data.prompt_version ?? "unknown"
        ].join("|");

        await chrome.storage.local.set({
            [BACKEND_PROFILE_KEY]: fingerprint
        }).catch(() => {});

        return fingerprint;
    } catch {
        // 后端暂时不可用时沿用上次指纹，缓存仍可离线命中。
        const stored = await chrome.storage.local.get(
            BACKEND_PROFILE_KEY
        );

        return stored[BACKEND_PROFILE_KEY] || "unknown";
    }
}

async function translateImage(image, previous = {}) {
    const { localToken } = await chrome.storage.session.get("localToken");

    if (!localToken) {
        throw new Error(
            "尚未配置本地服务访问令牌，请在扩展设置中配置"
        );
    }

    if (typeof localToken !== "string" ||
        !TOKEN_PATTERN.test(localToken)) {
        throw new Error(
            "本地服务访问令牌格式无效，应为 64 位小写十六进制"
        );
    }

    if (typeof image !== "string" ||
        !image.startsWith("data:image/png;base64,") ||
        image.length > MAX_IMAGE_DATA_URL_LENGTH) {
        throw new Error("无效图像或图像过大（上限约 5MB）");
    }

    const bytes = Uint8Array.from(
        atob(image.split(",")[1]),
        c => c.charCodeAt(0)
    );

    const blob = new Blob([bytes], { type: "image/png" });

    const form = new FormData();
    form.append("file", blob, "capture.png");

    const previousSource = typeof previous.source === "string"
        ? previous.source.slice(0, MAX_CONTEXT_CHARS)
        : "";
    const previousTranslation =
        typeof previous.translation === "string"
            ? previous.translation.slice(0, MAX_CONTEXT_CHARS)
            : "";

    if (previousSource) {
        form.append("previous_source", previousSource);
    }

    if (previousTranslation) {
        form.append("previous_translation", previousTranslation);
    }

    let response;

    try {
        response = await fetch(
            "http://127.0.0.1:8765/translate",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${localToken}`
                },
                body: form
            }
        );
    } catch {
        throw new Error(
            "无法连接本地服务，请确认后端已在 127.0.0.1:8765 启动"
        );
    }

    if (!response.ok) {
        const message = await readErrorMessage(response);

        throw new Error(
            message || fallbackStatusMessage(response.status)
        );
    }

    try {
        return await response.json();
    } catch {
        throw new Error("本地服务返回了无效响应");
    }
}

chrome.runtime.onMessage.addListener(
    (message, sender, sendResponse) => {
        if (!sender.url?.startsWith(
            "https://weread.qq.com/web/reader/"
        )) {
            return;
        }

        if (message.type === "CONTENT_LOG") {
            console.log("[content]", message.message);
            return;
        }

        if (message.type === "GET_BACKEND_PROFILE") {
            getBackendProfile()
                .then(fingerprint => sendResponse({ fingerprint }))
                .catch(() => sendResponse({ fingerprint: "unknown" }));

            return true;
        }

        if (message.type !== "TRANSLATE_IMAGE") {
            return;
        }

        translateImage(message.image, {
            source: message.previousSource,
            translation: message.previousTranslation
        })
            .then(data => sendResponse({
                success: true,
                data
            }))
            .catch(error => sendResponse({
                success: false,
                error: error.message
            }));

        return true;
    }
);
