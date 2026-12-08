// 测试浏览器共享配置。
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    ".."
);

export const EXTENSION_DIR = path.join(ROOT, "extension");

export const PROFILE_DIR =
    process.env.WR_TEST_PROFILE || path.join(ROOT, ".playwright-profile");

export const ARTIFACT_DIR = path.join(ROOT, ".test-artifacts");

export const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export const READER_URL_PATTERN = /^https:\/\/weread\.qq\.com\/web\/reader\//;

// 当前 Chromium 的自动选页只对 ASCII 标题可靠：
// - 中文标题与 flag 值相同也会匹配失败；
// - --auto-select-tab-capture-source-by-url 在该构建中无效。
// 因此回归测试会先把标签页标题临时改为该 ASCII 值，再触发截图授权。
export const CAPTURE_TITLE =
    process.env.WR_CAPTURE_SOURCE_TITLE || "WR Test Tab";

export function extensionArgs() {
    return [
        `--disable-extensions-except=${EXTENSION_DIR}`,
        `--load-extension=${EXTENSION_DIR}`,
        "--no-first-run",
        "--no-default-browser-check",
        // 仅测试浏览器：自动选择测试标签页，避免人工操作截图授权。
        `--auto-select-tab-capture-source-by-title=${CAPTURE_TITLE}`
    ];
}

export function launchOptions() {
    return {
        headless: false,
        viewport: null,
        locale: "zh-CN",
        ignoreDefaultArgs: ["--disable-extensions"],
        args: extensionArgs()
    };
}

export async function getServiceWorker(context) {
    const existing = context.serviceWorkers();

    if (existing.length) return existing[0];

    return context.waitForEvent("serviceworker", { timeout: 15000 });
}

export async function injectToken(context, token) {
    if (!TOKEN_PATTERN.test(token)) {
        throw new Error("测试 Token 必须是 64 位小写十六进制");
    }

    const worker = await getServiceWorker(context);

    await worker.evaluate(
        value => chrome.storage.session.set({ localToken: value }),
        token
    );

    return worker;
}
