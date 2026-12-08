// 扩展回归测试。
//
// 默认目标：本地合成阅读页 fixture + mock 翻译服务，不需要登录或 API Key。
// 真实站点：WR_TEST_TARGET=weread WR_READER_URL=<阅读页 URL> npm run regression
// 真实后端：WR_USE_REAL_BACKEND=1 WR_LOCAL_TOKEN=<64 位十六进制> npm run regression
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import {
    ARTIFACT_DIR,
    CAPTURE_TITLE,
    PROFILE_DIR,
    READER_URL_PATTERN,
    ROOT,
    TOKEN_PATTERN,
    injectToken,
    launchOptions
} from "./browser-config.mjs";
import { startMockServer } from "./mock-server.mjs";

const TARGET = process.env.WR_TEST_TARGET === "weread" ? "weread" : "fixture";
const USE_REAL_BACKEND = process.env.WR_USE_REAL_BACKEND === "1";
const FIXTURE_URL = "https://weread.qq.com/web/reader/fixture";
const FIXTURE_HTML = fs.readFileSync(
    path.join(ROOT, "tools", "fixtures", "reader.html"),
    "utf8"
);

const results = [];
const pageLogs = [];

let realInitialOverlayText = "";
let extensionId = "";

let context;
let page;
let mock;

function log(...values) {
    console.log("[regression]", ...values);
}

async function step(name, fn) {
    log(`--- ${name}`);

    try {
        const detail = await fn();

        results.push({ name, ok: true, detail });
        log(`PASS ${name}${detail ? `：${detail}` : ""}`);
    } catch (error) {
        results.push({ name, ok: false, error: error.message });
        log(`FAIL ${name}：${error.message}`);
        throw error;
    }
}

function readLayout() {
    const selectors = [
        ".renderTargetContent",
        ".renderTargetContainer",
        ".readerChapterContent",
        ".readerContent"
    ];
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = window.innerHeight;
    const header = document.querySelector(".readerTopBar");
    let visibleTop = 0;

    if (header) {
        const style = getComputedStyle(header);
        const rect = header.getBoundingClientRect();

        if (style.display !== "none" &&
            style.visibility !== "hidden" &&
            rect.height > 0 &&
            rect.bottom > 0) {
            visibleTop = Math.min(rect.bottom, viewportHeight);
        }
    }

    let bounds = null;
    let selector = null;

    for (const candidate of selectors) {
        const elements = [...document.querySelectorAll(candidate)];
        let best = null;

        for (const element of elements) {
            const rect = element.getBoundingClientRect();

            if (rect.width <= 0 || rect.height <= 0) continue;

            const style = getComputedStyle(element);

            if (style.display === "none" ||
                style.visibility === "hidden") {
                continue;
            }

            const left = Math.max(0, rect.left);
            const right = Math.min(viewportWidth, rect.right);
            const top = Math.max(visibleTop, rect.top);
            const bottom = Math.min(viewportHeight, rect.bottom);
            const width = right - left;
            const height = bottom - top;

            if (width < 24 || height < 24) continue;

            const area = width * height;

            if (!best || area > best.area) {
                best = {
                    area,
                    bounds: { x: left, y: top, width, height }
                };
            }
        }

        if (best) {
            bounds = best.bounds;
            selector = candidate;
            break;
        }
    }

    return {
        scrollY: window.scrollY,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        scrollHeight: document.documentElement.scrollHeight,
        bounds,
        selector,
        canvases: [...document.querySelectorAll("canvas")].map(canvas => {
            const rect = canvas.getBoundingClientRect();

            return {
                top: rect.top,
                bottom: rect.bottom,
                width: rect.width,
                height: rect.height
            };
        })
    };
}

async function getLayout() {
    return page.evaluate(readLayout);
}

function maxLayoutDelta(a, b) {
    if (!a?.bounds || !b?.bounds) return Infinity;

    return Math.max(
        Math.abs(a.scrollY - b.scrollY),
        Math.abs(a.bounds.x - b.bounds.x),
        Math.abs(a.bounds.y - b.bounds.y),
        Math.abs(a.bounds.width - b.bounds.width),
        Math.abs(a.bounds.height - b.bounds.height)
    );
}

async function waitForStableLayout(timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    let previous = await getLayout();

    while (Date.now() < deadline) {
        await page.waitForTimeout(150);

        const current = await getLayout();

        if (maxLayoutDelta(previous, current) <= 2) return current;

        previous = current;
    }

    return getLayout();
}

async function readOverlay() {
    return page.evaluate(() => {
        const overlay = document.querySelector("#wr-english-overlay");

        if (!overlay) return null;

        const rect = overlay.getBoundingClientRect();
        const style = getComputedStyle(overlay);
        const button = document.querySelector("#wr-translate-test");

        return {
            text: overlay.textContent,
            style: {
                background: style.backgroundColor,
                color: style.color
            },
            rect: {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height
            },
            buttonText: button?.textContent
        };
    });
}

async function restoreOverlay() {
    const overlay = await page.$("#wr-english-overlay");

    if (!overlay) return;

    await page.click("#wr-translate-test");
    await page.waitForSelector("#wr-english-overlay", {
        state: "detached",
        timeout: 5000
    });
}

function lastContextLog() {
    return pageLogs
        .filter(line => line.includes("翻译上下文："))
        .at(-1) || "";
}

function lastCacheLog() {
    return pageLogs
        .filter(line => line.includes("缓存："))
        .at(-1) || "";
}

function parseCssRgb(value) {
    const parts = value.match(/\d+(?:\.\d+)?/g);

    if (!parts || parts.length < 3) return null;

    return parts.slice(0, 3).map(Number);
}

function relativeLuminance(rgb) {
    const channels = rgb.map(value => {
        const channel = value / 255;

        return channel <= 0.03928
            ? channel / 12.92
            : Math.pow((channel + 0.055) / 1.055, 2.4);
    });

    return 0.2126 * channels[0] +
        0.7152 * channels[1] +
        0.0722 * channels[2];
}

async function clearLocalCache() {
    const worker = context.serviceWorkers().at(-1) ||
        await context.waitForEvent("serviceworker", {
            timeout: 10000
        });

    await worker.evaluate(() => chrome.storage.local.clear());
}

async function setExtensionSettings(settings) {
    const worker = context.serviceWorkers().at(-1) ||
        await context.waitForEvent("serviceworker", {
            timeout: 10000
        });

    await worker.evaluate(
        value => chrome.storage.local.set({ wrSettings: value }),
        settings
    );
}

async function prepareCapture() {
    // 当前 Chromium 的自动选页只对 ASCII 标题可靠，仅修改测试标签页标题。
    await page.evaluate(title => {
        document.title = title;
    }, CAPTURE_TITLE);

    await page.waitForTimeout(100);
    await page.bringToFront();
}

async function translate(label) {
    await page.evaluate(() => {
        document.querySelector("#wr-translate-notice")?.remove();
    });

    await restoreOverlay();

    const before = await waitForStableLayout();
    const startedAt = Date.now();

    await prepareCapture();
    await page.click("#wr-translate-test");

    let outcome;

    try {
        outcome = await Promise.race([
            page.waitForSelector("#wr-english-overlay", {
                state: "visible",
                timeout: 30000
            }).then(() => "overlay"),
            page.waitForSelector("#wr-translate-notice", {
                state: "visible",
                timeout: 30000
            }).then(() => "notice")
        ]);
    } catch (error) {
        const buttonState = await page.evaluate(
            () => document.querySelector("#wr-translate-test")?.textContent
        );

        throw new Error(
            `${label}：等待译文或错误提示超时（${error.message}）；` +
            `按钮状态=${JSON.stringify(buttonState)}`
        );
    }

    if (outcome === "notice") {
        const text = await page.textContent("#wr-translate-notice");

        throw new Error(`${label}：出现错误提示「${text}」`);
    }

    const elapsedMs = Date.now() - startedAt;
    const overlay = await readOverlay();

    assert.ok(overlay, `${label}：译文层不存在`);
    assert.ok(overlay.text?.trim(), `${label}：译文内容为空`);

    if (!USE_REAL_BACKEND) {
        assert.equal(overlay.text, "MOCK TRANSLATION OK",
            `${label}：译文内容不符合预期`);
    }
    assert.ok(Math.abs(overlay.rect.x - before.bounds.x) <= 1.5,
        `${label}：译文层 x 偏移（${overlay.rect.x} vs ${before.bounds.x}）`);
    assert.ok(Math.abs(overlay.rect.y - before.bounds.y) <= 1.5,
        `${label}：译文层 y 偏移（${overlay.rect.y} vs ${before.bounds.y}）`);
    assert.ok(Math.abs(overlay.rect.width - before.bounds.width) <= 1.5,
        `${label}：译文层宽度不符（${overlay.rect.width} vs ${before.bounds.width}）`);
    assert.ok(Math.abs(overlay.rect.height - before.bounds.height) <= 1.5,
        `${label}：译文层高度不符（${overlay.rect.height} vs ${before.bounds.height}）`);

    return { before, overlay, elapsedMs };
}

async function expectTranslationError(label, pattern) {
    await page.evaluate(() => {
        document.querySelector("#wr-translate-notice")?.remove();
    });

    await restoreOverlay();
    await waitForStableLayout();
    await prepareCapture();
    await page.click("#wr-translate-test");

    await page.waitForSelector("#wr-translate-notice", {
        state: "visible",
        timeout: 30000
    });

    const text = await page.textContent("#wr-translate-notice");

    assert.match(text, pattern, `${label}：错误提示不符：${text}`);
    assert.doesNotMatch(
        text,
        /HTTP \d{3}/,
        `${label}：不应向用户显示原始状态码`
    );
    assert.equal(
        await page.$("#wr-english-overlay"),
        null,
        `${label}：请求失败时不应渲染覆盖层`
    );

    await page.waitForFunction(
        () => document.querySelector("#wr-translate-test")
            ?.textContent === "译",
        null,
        { timeout: 10000 }
    );

    return text;
}

async function scrollTo(y) {
    await page.evaluate(value => window.scrollTo(0, value), y);
    await page.waitForTimeout(400);

    return waitForStableLayout();
}

async function resizeWindow(width, height) {
    let method = "setViewportSize";

    try {
        const session = await context.newCDPSession(page);
        const { windowId } = await session.send("Browser.getWindowForTarget");

        await session.send("Browser.setWindowBounds", {
            windowId,
            bounds: { windowState: "normal" }
        });
        await session.send("Browser.setWindowBounds", {
            windowId,
            bounds: { width, height }
        });

        method = "window";
        await page.waitForTimeout(500);

        const current = await page.evaluate(
            () => ({ width: window.innerWidth, height: window.innerHeight })
        );

        if (Math.abs(current.width - width) < 20 &&
            Math.abs(current.height - height) < 20) {
            return method;
        }
    } catch {
        // 回退到页面视口模拟
    }

    await page.setViewportSize({ width, height });
    await page.waitForTimeout(500);

    return method;
}

async function latestCapture() {
    if (!mock) return null;

    const request = mock.requests.at(-1);

    assert.ok(request, "mock 服务未收到截图请求");
    assert.ok(request.width > 0 && request.height > 0,
        `截图尺寸无效：${request.width}x${request.height}`);

    return request;
}

async function runFixtureTests() {
    await step("fixture 页面加载", async () => {
        await page.goto(FIXTURE_URL, {
            waitUntil: "domcontentloaded",
            timeout: 30000
        });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 30000
        });

        const title = await page.title();
        const versionTitle = await page.getAttribute(
            "#wr-translate-test",
            "title"
        );
        const manifest = JSON.parse(fs.readFileSync(
            path.join(ROOT, "extension", "manifest.json"),
            "utf8"
        ));

        assert.ok(title.includes("微信读书"), `页面标题异常：${title}`);
        assert.ok(versionTitle.includes(`v${manifest.version}`),
            `按钮版本异常：${versionTitle}`);

        return `title=${title}，扩展 v${manifest.version}`;
    });

    await step("初始位置翻译", async () => {
        const { before, elapsedMs } = await translate("初始位置");
        const capture = await latestCapture();

        if (capture) {
            assert.ok(capture.width >= before.bounds.width,
                `截图宽度异常：${capture.width} < ${before.bounds.width}`);
        }

        return `${before.selector} ${before.bounds.width}x${before.bounds.height}` +
            `，截图 ${capture ? `${capture.width}x${capture.height}` : "真实后端"}` +
            `，耗时 ${elapsedMs}ms`;
    });

    await step("滚动后翻译（BUG-001）", async () => {
        const initialLayout = await getLayout();
        const maxScroll = Math.max(
            0,
            initialLayout.scrollHeight - initialLayout.innerHeight
        );
        const positions = [1500, 5833, 12000, 20000, maxScroll];
        const details = [];

        for (const requested of positions) {
            const position = Math.min(requested, maxScroll);
            const layout = await scrollTo(position);

            assert.ok(layout.bounds, `scrollY=${position} 未定位到正文`);
            assert.ok(Math.abs(layout.scrollY - position) < 2 ||
                position === maxScroll,
            `滚动失败：期望 ${position}，实际 ${layout.scrollY}`);

            if (position === 5833) {
                const offscreen = layout.canvases.every(canvas =>
                    canvas.bottom <= 0 || canvas.top >= layout.innerHeight
                );

                assert.ok(offscreen,
                    "BUG-001 复现条件未满足：仍有 Canvas 在视口内");
            }

            const { before } = await translate(`scrollY=${position}`);
            const capture = await latestCapture();

            details.push(
                `${Math.round(layout.scrollY)}px ` +
                `${before.bounds.width}x${before.bounds.height}` +
                (capture ? ` -> ${capture.width}x${capture.height}` : "")
            );

            await restoreOverlay();
        }

        return details.join(" ");
    });

    await step("跨屏上下文衔接（BUG-005）", async () => {
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 30000
        });
        await scrollTo(0);

        await translate("上下文首屏");
        await restoreOverlay();

        assert.match(lastContextLog(), /未使用/,
            "首屏不应携带跨屏上下文");

        await scrollTo(400);
        await translate("上下文第二屏");
        await restoreOverlay();

        const secondLog = lastContextLog();

        assert.match(secondLog, /已使用上一屏/,
            "第二屏应携带跨屏上下文");

        await scrollTo(0);
        await translate("上滚后翻译");
        await restoreOverlay();

        assert.match(lastContextLog(), /未使用/,
            "上滚后不应携带跨屏上下文");

        return secondLog.replace("[log] ", "");
    });

    await step("窗口缩放后翻译（BUG-002）", async () => {
        await scrollTo(0);

        const original = await page.evaluate(() => ({
            width: window.outerWidth,
            height: window.outerHeight
        }));

        const details = [];

        for (const [width, height] of [[1000, 700], [1400, 900]]) {
            await resizeWindow(width, height);
            const layout = await waitForStableLayout();

            const { before } = await translate(`窗口 ${width}x${height}`);
            const capture = await latestCapture();

            details.push(
                `${layout.innerWidth}x${layout.innerHeight} ` +
                `${before.bounds.width}x${before.bounds.height}` +
                (capture ? ` -> ${capture.width}x${capture.height}` : "")
            );

            await restoreOverlay();
        }

        await resizeWindow(original.width, original.height);
        await waitForStableLayout();

        await translate("恢复原窗口");
        await restoreOverlay();

        return details.join(" ");
    });

    await step("翻译期间缩放应丢弃译文（BUG-002）", async () => {
        await scrollTo(0);
        await clearLocalCache();
        if (mock) mock.setDelay(4000);

        await prepareCapture();
        await page.click("#wr-translate-test");

        await page.waitForFunction(
            () => document.querySelector("#wr-translate-test")
                ?.textContent === "识",
            null,
            { timeout: 20000 }
        );

        const before = await page.evaluate(() => ({
            width: window.innerWidth,
            height: window.innerHeight
        }));
        const target = before.width >= 1200
            ? { width: 1000, height: 700 }
            : { width: 1400, height: 900 };

        await resizeWindow(target.width, target.height);

        const after = await page.evaluate(() => ({
            width: window.innerWidth,
            height: window.innerHeight
        }));

        assert.ok(
            Math.abs(after.width - before.width) > 50 ||
            Math.abs(after.height - before.height) > 50,
            `窗口缩放未生效：${before.width}x${before.height} -> ` +
            `${after.width}x${after.height}`
        );

        await page.waitForSelector("#wr-translate-notice", {
            state: "visible",
            timeout: 20000
        });

        const text = await page.textContent("#wr-translate-notice");
        const overlay = await page.$("#wr-english-overlay");

        if (mock) mock.setDelay(400);

        assert.match(text, /阅读位置已变化/,
            `错误提示不符合预期：${text}`);
        assert.equal(overlay, null, "位置变化后仍渲染了译文");

        await page.evaluate(() => {
            document.querySelector("#wr-translate-notice")?.remove();
        });

        return text;
    });

    await step("译文显示期间滚动应恢复中文", async () => {
        await scrollTo(0);
        await translate("滚动失效测试");

        await page.evaluate(() => window.scrollBy(0, 200));
        await page.waitForSelector("#wr-english-overlay", {
            state: "detached",
            timeout: 5000
        });

        const buttonText = await page.textContent("#wr-translate-test");

        assert.equal(buttonText, "译", "恢复后按钮文案未复位");

        return "滚动 200px 后译文层已移除";
    });

    await step("连续多次中英文切换", async () => {
        await scrollTo(0);

        for (let index = 0; index < 3; index += 1) {
            await translate(`第 ${index + 1} 次翻译`);
            await restoreOverlay();
        }

        return "3 次连续切换通过";
    });

    await step("深色模式覆盖层（Step 5）", async () => {
        await clearLocalCache();

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 30000
        });
        await scrollTo(0);

        await page.evaluate(() => {
            document.body.style.backgroundColor = "#262628";
            document.documentElement.style.backgroundColor = "#262628";

            const content = document.querySelector(
                ".renderTargetContent"
            );

            content.style.backgroundColor = "#262628";
            content.style.color = "#d0d3d8";
        });

        if (mock) mock.setDelay(400);

        const { overlay } = await translate("深色模式");
        const background = parseCssRgb(overlay.style.background);
        const color = parseCssRgb(overlay.style.color);

        assert.ok(
            background && relativeLuminance(background) < 0.2,
            `覆盖层背景不是深色：${overlay.style.background}`
        );
        assert.ok(
            color && relativeLuminance(color) > 0.5,
            `覆盖层文字不是浅色：${overlay.style.color}`
        );

        await restoreOverlay();

        return `bg=${overlay.style.background} ` +
            `color=${overlay.style.color}`;
    });

    await step("本地译文缓存（Step 5）", async () => {
        await clearLocalCache();

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 30000
        });
        await scrollTo(0);

        if (mock) mock.setDelay(400);

        const beforeFirst = mock ? mock.requests.length : 0;

        await translate("缓存首屏");
        await restoreOverlay();

        assert.match(lastCacheLog(), /未命中/,
            "首次翻译未记录缓存未命中");

        if (mock) {
            assert.equal(mock.requests.length, beforeFirst + 1,
                "首次翻译未请求后端");
        }

        const beforeSecond = mock ? mock.requests.length : 0;

        await translate("缓存重复");
        await restoreOverlay();

        assert.match(lastCacheLog(), /命中/,
            "重复翻译未命中缓存");

        if (mock) {
            assert.equal(mock.requests.length, beforeSecond,
                "缓存命中仍请求了后端");
        }

        await scrollTo(400);

        const beforeThird = mock ? mock.requests.length : 0;

        await translate("缓存新位置");
        await restoreOverlay();

        assert.match(lastCacheLog(), /未命中/,
            "新位置不应命中缓存");

        if (mock) {
            assert.equal(mock.requests.length, beforeThird + 1,
                "新位置未请求后端");
        }

        await scrollTo(0);

        const beforeFourth = mock ? mock.requests.length : 0;

        await translate("缓存回访");
        await restoreOverlay();

        assert.match(lastCacheLog(), /命中/,
            "回到原位置应命中缓存");

        if (mock) {
            assert.equal(mock.requests.length, beforeFourth,
                "回访缓存仍请求了后端");
        }

        return "未命中 → 命中 → 新位置 → 回访命中";
    });

    await step("配置变化后缓存失效（v0.0.14）", async () => {
        if (!mock) {
            return "真实后端，跳过配置指纹测试";
        }

        await clearLocalCache();

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 30000
        });
        await scrollTo(0);

        if (mock) mock.setDelay(400);

        try {
            mock.setHealth({
                translator: "mock-model-a",
                provider: "mock",
                prompt_version: 1
            });

            const beforeFirst = mock.requests.length;

            await translate("配置 A 首屏");
            await restoreOverlay();

            assert.equal(mock.requests.length, beforeFirst + 1,
                "配置 A 首次翻译未请求后端");

            const beforeSecond = mock.requests.length;

            await translate("配置 A 重复");
            await restoreOverlay();

            assert.match(lastCacheLog(), /命中/,
                "相同配置下未命中缓存");
            assert.equal(mock.requests.length, beforeSecond,
                "相同配置缓存命中仍请求了后端");

            mock.setHealth({ translator: "mock-model-b" });

            const beforeThird = mock.requests.length;

            await translate("配置 B 首屏");
            await restoreOverlay();

            assert.match(lastCacheLog(), /未命中/,
                "模型变化后仍命中旧缓存");
            assert.equal(mock.requests.length, beforeThird + 1,
                "模型变化后未请求后端");
        } finally {
            mock.setHealth({
                translator: "mock-model",
                provider: "mock",
                prompt_version: 1
            });
            await clearLocalCache();
        }

        return "相同配置命中，模型变化后失效";
    });

    await step("手动共享会话复用（Step 5）", async () => {
        await clearLocalCache();

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 30000
        });
        await scrollTo(0);

        if (mock) mock.setDelay(400);

        const authCount = () => pageLogs
            .filter(line => line.includes("捕获：授权完成"))
            .length;

        const beforeFirst = authCount();

        await translate("手动会话首屏");
        await restoreOverlay();

        assert.equal(authCount(), beforeFirst + 1,
            "首次翻译未建立授权会话");
        assert.ok(await page.isVisible("#wr-capture-status"),
            "共享状态按钮未显示");

        await scrollTo(400);
        const beforeSecond = authCount();

        await translate("手动会话第二屏");
        await restoreOverlay();

        assert.equal(authCount(), beforeSecond,
            "复用共享会话时仍重新授权");
        assert.ok(await page.isVisible("#wr-capture-status"),
            "共享状态按钮消失");

        await page.click("#wr-capture-status");
        await page.waitForSelector("#wr-capture-status", {
            state: "hidden",
            timeout: 5000
        });

        await scrollTo(800);
        const beforeThird = authCount();

        await translate("停止共享后翻译");
        await restoreOverlay();

        assert.equal(authCount(), beforeThird + 1,
            "停止共享后未重新授权");

        return "首次授权 → 复用 → 停止后重新授权";
    });

    await step("自动滚动连续翻译（Step 5）", async () => {
        await clearLocalCache();

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector("#wr-auto-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 30000
        });
        await scrollTo(0);

        if (mock) mock.setDelay(400);

        // 模拟页面级平滑滚动，验证自动滚动不会在翻译期间继续动画。
        await page.evaluate(() => {
            document.documentElement.style.scrollBehavior = "smooth";
        });

        await prepareCapture();

        const startLogIndex = pageLogs.length;
        const startScroll = await page.evaluate(() => window.scrollY);
        const autoTranslations = [];
        let lastAutoText = "";

        const collectOverlay = async () => {
            const text = await page.evaluate(() =>
                document.querySelector("#wr-english-overlay")
                    ?.textContent || ""
            ).catch(() => "");

            if (text && text !== lastAutoText) {
                autoTranslations.push(text);
                lastAutoText = text;
            }
        };

        await page.click("#wr-auto-translate-test");

        const deadline = Date.now() + 90000;
        const screenLogCount = () => pageLogs
            .slice(startLogIndex)
            .filter(line => line.includes("连续翻译单屏耗时"))
            .length;

        while (screenLogCount() < 2 && Date.now() < deadline) {
            await collectOverlay();
            await page.waitForTimeout(250);
        }

        await collectOverlay();

        assert.ok(
            screenLogCount() >= 2,
            `自动翻译未完成两屏：${screenLogCount()}`
        );

        const autoText = await page.textContent(
            "#wr-auto-translate-test"
        );

        assert.equal(autoText, "停", "连续翻译按钮未进入运行状态");

        await page.click("#wr-auto-translate-test");

        await page.waitForFunction(
            () => document.querySelector("#wr-auto-translate-test")
                ?.textContent === "连",
            null,
            { timeout: 30000 }
        );

        const endScroll = await page.evaluate(() => window.scrollY);
        const screens = screenLogCount();
        const contextLogs = pageLogs
            .slice(startLogIndex)
            .filter(line => line.includes("翻译上下文："));

        assert.ok(screens >= 2,
            `自动翻译屏数不足：${screens}`);
        assert.ok(contextLogs.length >= 2,
            "自动翻译上下文日志不足 2 条");
        assert.match(contextLogs[0], /未使用/,
            "自动翻译首屏不应携带上下文");
        assert.match(contextLogs[1], /已使用上一屏/,
            "自动翻译第二屏应携带上下文");

        if (!mock) {
            fs.writeFileSync(
                path.join(ARTIFACT_DIR, "auto-review.json"),
                JSON.stringify(autoTranslations, null, 2)
            );
        }

        assert.ok(
            endScroll > startScroll + 100,
            `自动滚动未推进：${startScroll} -> ${endScroll}`
        );

        if (await page.$("#wr-english-overlay")) {
            await page.click("#wr-translate-test");
            await page.waitForSelector("#wr-english-overlay", {
                state: "detached",
                timeout: 10000
            });
        }

        await page.evaluate(() => {
            document.documentElement.style.scrollBehavior = "";
        });

        return `${screens} 屏，滚动 ` +
            `${Math.round(endScroll - startScroll)}px`;
    });

    await step("顶部栏变化不丢弃译文（v0.0.15）", async () => {
        if (!mock) {
            return "真实后端，跳过顶部栏时序测试";
        }

        await clearLocalCache();

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 30000
        });
        await scrollTo(0);

        mock.setDelay(1500);

        const topBar = ".readerTopBar";
        const beforeRequests = mock.requests.length;

        try {
            await page.evaluate(() => {
                document.querySelector("#wr-translate-notice")?.remove();
            });
            await prepareCapture();
            await page.click("#wr-translate-test");

            const deadline = Date.now() + 10000;

            while (
                mock.requests.length === beforeRequests &&
                Date.now() < deadline
            ) {
                await page.waitForTimeout(50);
            }

            assert.equal(
                mock.requests.length,
                beforeRequests + 1,
                "顶部栏测试未收到截图请求"
            );

            // 模拟微信读书在翻译请求期间自动收起顶部栏。
            await page.evaluate(selector => {
                const bar = document.querySelector(selector);

                if (bar) bar.style.display = "none";
            }, topBar);

            let outcome;

            try {
                outcome = await Promise.race([
                    page.waitForSelector("#wr-english-overlay", {
                        state: "visible",
                        timeout: 30000
                    }).then(() => "overlay"),
                    page.waitForSelector("#wr-translate-notice", {
                        state: "visible",
                        timeout: 30000
                    }).then(() => "notice")
                ]);
            } catch (error) {
                throw new Error(
                    `顶部栏变化测试等待超时：${error.message}`
                );
            }

            if (outcome === "notice") {
                const text = await page.textContent("#wr-translate-notice");

                throw new Error(
                    `顶部栏变化导致误报：${text}`
                );
            }

            const overlay = await readOverlay();

            assert.ok(overlay?.text?.trim(), "顶部栏变化后译文为空");
            assert.equal(overlay.text, "MOCK TRANSLATION OK");

            return "顶部栏隐藏后译文仍保留";
        } finally {
            await page.evaluate(selector => {
                const bar = document.querySelector(selector);

                if (bar) bar.style.display = "";
            }, topBar).catch(() => {});

            mock.setDelay(400);

            if (await page.$("#wr-english-overlay")) {
                await page.click("#wr-translate-test").catch(() => {});
                await page.waitForSelector("#wr-english-overlay", {
                    state: "detached",
                    timeout: 5000
                }).catch(() => {});
            }

            await page.evaluate(() => {
                document.querySelector("#wr-translate-notice")?.remove();
            }).catch(() => {});
        }
    });

    await step("连续翻译遇到外部滚动自动重试（v0.0.16）", async () => {
        if (!mock) {
            return "真实后端，跳过外部滚动测试";
        }

        await clearLocalCache();

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#wr-auto-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 30000
        });
        await scrollTo(0);

        mock.setDelay(1500);

        const startLogIndex = pageLogs.length;
        const beforeRequests = mock.requests.length;

        try {
            await page.evaluate(() => {
                document.querySelector("#wr-translate-notice")?.remove();
            });
            await prepareCapture();
            await page.click("#wr-auto-translate-test");

            const deadline = Date.now() + 10000;

            while (
                mock.requests.length === beforeRequests &&
                Date.now() < deadline
            ) {
                await page.waitForTimeout(50);
            }

            assert.equal(
                mock.requests.length,
                beforeRequests + 1,
                "外部滚动测试未收到首次截图请求"
            );

            // 模拟阅读进度同步或外部脚本在翻译期间滚动页面。
            await page.evaluate(() => window.scrollBy(0, 300));

            let outcome;

            try {
                outcome = await Promise.race([
                    page.waitForSelector("#wr-english-overlay", {
                        state: "visible",
                        timeout: 30000
                    }).then(() => "overlay"),
                    page.waitForSelector("#wr-translate-notice", {
                        state: "visible",
                        timeout: 30000
                    }).then(() => "notice")
                ]);
            } catch (error) {
                throw new Error(
                    `外部滚动测试等待超时：${error.message}`
                );
            }

            if (outcome === "notice") {
                const text = await page.textContent("#wr-translate-notice");

                throw new Error(
                    `外部滚动后连续翻译失败：${text}`
                );
            }

            const stepLogs = pageLogs.slice(startLogIndex).join("\n");

            assert.match(
                stepLogs,
                /连续翻译检测到页面滚动/,
                "连续翻译未记录重新定位日志"
            );
            assert.doesNotMatch(
                stepLogs,
                /连续翻译失败/,
                "外部滚动导致连续翻译失败"
            );

            return "丢弃旧译文后重新定位成功";
        } finally {
            mock.setDelay(400);

            const autoText = await page
                .textContent("#wr-auto-translate-test")
                .catch(() => "");

            if (autoText === "停") {
                await page.click("#wr-auto-translate-test").catch(() => {});
                await page.waitForFunction(
                    () => document.querySelector("#wr-auto-translate-test")
                        ?.textContent === "连",
                    null,
                    { timeout: 10000 }
                ).catch(() => {});
            }

            if (await page.$("#wr-english-overlay")) {
                await page.click("#wr-translate-test").catch(() => {});
                await page.waitForSelector("#wr-english-overlay", {
                    state: "detached",
                    timeout: 5000
                }).catch(() => {});
            }

            await page.evaluate(() => {
                document.querySelector("#wr-translate-notice")?.remove();
            }).catch(() => {});
        }
    });

    await step("扩展设置页面（Step 5）", async () => {
        const optionsPage = await context.newPage();

        await optionsPage.goto(
            `chrome-extension://${extensionId}/options.html`,
            { waitUntil: "domcontentloaded", timeout: 30000 }
        );
        await optionsPage.waitForSelector("#token", {
            timeout: 10000
        });

        const originalToken = await optionsPage.evaluate(
            () => chrome.storage.session.get("localToken")
                .then(result => result.localToken)
        );

        assert.ok(
            originalToken && originalToken.length === 64,
            "设置页测试前缺少本地 Token"
        );

        const testToken = "b".repeat(64);

        await optionsPage.fill("#token", testToken);
        await optionsPage.click("#save-token");
        await optionsPage.waitForFunction(
            () => document.querySelector("#token-status")
                ?.textContent.includes("已保存"),
            null,
            { timeout: 5000 }
        );

        const storedToken = await optionsPage.evaluate(
            () => chrome.storage.session.get("localToken")
                .then(result => result.localToken)
        );

        assert.equal(storedToken, testToken);

        await optionsPage.evaluate(
            token => chrome.storage.session.set({
                localToken: token
            }),
            originalToken
        );

        await optionsPage.click("#check-health");
        await optionsPage.waitForFunction(
            () => document.querySelector("#health-status")
                ?.textContent.includes("已连接"),
            null,
            { timeout: 10000 }
        );

        if (mock) {
            const healthStatus =
                await optionsPage.textContent("#health-status");

            assert.ok(
                healthStatus.includes("mock-model"),
                `健康检查未显示后端模型：${healthStatus}`
            );
        }

        await optionsPage.selectOption("#overlay-theme", "dark");
        await optionsPage.selectOption("#session-ttl", "300");
        await optionsPage.waitForTimeout(300);

        const storedSettings = await optionsPage.evaluate(
            () => chrome.storage.local.get("wrSettings")
                .then(result => result.wrSettings)
        );

        assert.equal(storedSettings.overlayTheme, "dark");
        assert.equal(storedSettings.manualSessionTtlSeconds, 300);

        await optionsPage.click("#refresh-cache");
        await optionsPage.waitForTimeout(200);

        const cacheSummary =
            await optionsPage.textContent("#cache-summary");

        assert.ok(
            cacheSummary.includes("条"),
            `缓存摘要异常：${cacheSummary}`
        );

        await optionsPage.click("#clear-cache");
        await optionsPage.waitForFunction(
            () => document.querySelector("#cache-status")
                ?.textContent.includes("已清空"),
            null,
            { timeout: 5000 }
        );

        const cacheCount = await optionsPage.evaluate(async () => {
            const all = await chrome.storage.local.get(null);

            return Object.keys(all)
                .filter(key => key.startsWith("wr-cache-"))
                .length;
        });

        assert.equal(cacheCount, 0);
        await optionsPage.close();

        await scrollTo(0);

        if (mock) mock.setDelay(400);

        const { overlay } = await translate("主题偏好深色");
        const background = parseCssRgb(overlay.style.background);

        assert.ok(
            background && relativeLuminance(background) < 0.2,
            `主题偏好未生效：${overlay.style.background}`
        );

        await restoreOverlay();
        await setExtensionSettings({
            overlayTheme: "auto",
            manualSessionTtlSeconds: 120
        });

        return "Token、连接、缓存、主题偏好通过";
    });

    await step("后端错误提示（v0.0.13）", async () => {
        if (!mock) {
            return "真实后端，跳过错误注入测试";
        }

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 30000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 30000
        });
        await scrollTo(0);
        await clearLocalCache();

        const details = [];

        try {
            mock.setFailure({
                status: 429,
                code: "translation_rate_limited",
                message: "翻译服务请求过于频繁，请稍后重试"
            });

            const limited = await expectTranslationError(
                "限流",
                /翻译服务请求过于频繁/
            );

            details.push(limited);

            // message 为空时，扩展应使用状态码对应的通用文案。
            mock.setFailure({
                status: 504,
                code: "translation_timeout",
                message: ""
            });

            const timeout = await expectTranslationError(
                "超时兜底",
                /翻译服务响应超时/
            );

            details.push(timeout);
        } finally {
            mock.clearFailure();
            await page.evaluate(() => {
                document.querySelector("#wr-translate-notice")?.remove();
            });
        }

        return details
            .map(text => text.replace("翻译失败：", ""))
            .join("；");
    });
}

async function runWereadTests() {
    const url = process.env.WR_READER_URL;

    assert.ok(url && READER_URL_PATTERN.test(url),
        "真实站点测试需要 WR_READER_URL=<微信读书阅读页 URL>");

    await step("真实阅读页加载", async () => {
        await page.goto(url, {
            waitUntil: "domcontentloaded",
            timeout: 60000
        });
        await page.waitForSelector("#wr-translate-test", {
            state: "attached",
            timeout: 60000
        });
        await page.waitForSelector(".renderTargetContent", {
            state: "attached",
            timeout: 60000
        });
        await page.waitForTimeout(1500);

        const title = await page.title();
        const layout = await getLayout();

        assert.ok(layout.bounds, "真实阅读页未定位到正文");

        return `${title}，scrollY=${layout.scrollY}，` +
            `${layout.bounds.width}x${layout.bounds.height}`;
    });

    await step("真实阅读页初始位置翻译", async () => {
        const { before, overlay, elapsedMs } =
            await translate("真实阅读页");

        realInitialOverlayText = overlay.text;
        log("真实覆盖层配色：", JSON.stringify(overlay.style));

        return `${before.selector} ${before.bounds.width}x${before.bounds.height}` +
            `，耗时 ${elapsedMs}ms`;
    });

    await step("真实阅读页跨屏上下文（BUG-005）", async () => {
        await restoreOverlay();

        const layout = await getLayout();
        const maxScroll = layout.scrollHeight - layout.innerHeight;
        let start = layout.scrollY;
        let firstText = realInitialOverlayText;

        if (start + 400 > maxScroll) {
            start = Math.max(0, maxScroll - 1200);
            await scrollTo(start);
            const firstResult = await translate("真实上下文首屏");
            firstText = firstResult.overlay.text;
            await restoreOverlay();
        }

        await page.evaluate(() => window.scrollBy(0, 400));
        await page.waitForTimeout(500);
        await waitForStableLayout(5000);

        const secondResult = await translate("真实上下文第二屏");
        await restoreOverlay();

        if (!mock) {
            fs.writeFileSync(
                path.join(ARTIFACT_DIR, "context-review.json"),
                JSON.stringify({
                    first: firstText,
                    second: secondResult.overlay.text
                }, null, 2)
            );
        }

        const delta = (await getLayout()).scrollY - start;

        assert.ok(delta > 8, `未成功向下滚动：${delta}px`);

        if (mock) {
            const request = mock.requests.at(-1);

            assert.equal(request.contextUsed, true,
                "真实阅读页未携带跨屏上下文");
            assert.ok(request.previousSource.length > 0,
                "真实阅读页缺少上一屏原文");
        } else {
            assert.match(lastContextLog(), /已使用上一屏/,
                "真实阅读页日志未记录上下文使用");
        }

        return `向下滚动 ${Math.round(delta)}px 后携带上下文`;
    });

    await step("真实阅读页滚动后翻译（BUG-001）", async () => {
        const details = [];
        const { scrollHeight } = await getLayout();
        const ratios = [0.25, 0.5, 0.75, 0.95];

        for (const ratio of ratios) {
            const target = Math.round(scrollHeight * ratio);
            const layout = await scrollTo(target);

            assert.ok(layout.bounds,
                `滚动到 ${target} 后未定位到正文`);

            const { before } = await translate(`滚动 ${ratio * 100}%`);

            details.push(
                `${Math.round(layout.scrollY)}px ` +
                `(${before.bounds.width}x${before.bounds.height})`
            );

            await restoreOverlay();
        }

        return details.join(" ");
    });

    await step("真实阅读页窗口缩放后翻译（BUG-002）", async () => {
        const original = await page.evaluate(() => ({
            width: window.outerWidth,
            height: window.outerHeight,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight
        }));
        const target = original.innerWidth >= 1200
            ? { width: 1000, height: 700 }
            : { width: 1400, height: 900 };

        await resizeWindow(target.width, target.height);
        await waitForStableLayout(5000);

        const resized = await page.evaluate(() => ({
            width: window.innerWidth,
            height: window.innerHeight
        }));

        assert.ok(
            Math.abs(resized.width - original.innerWidth) > 50 ||
            Math.abs(resized.height - original.innerHeight) > 50,
            `窗口缩放未生效：${original.innerWidth}x${original.innerHeight}` +
            ` -> ${resized.width}x${resized.height}`
        );

        await translate("缩小窗口");
        await restoreOverlay();

        await resizeWindow(original.width, original.height);
        await waitForStableLayout(5000);
        await translate("恢复窗口");
        await restoreOverlay();

        return "缩小/恢复窗口翻译通过";
    });

    await step("真实阅读页自动滚动连续翻译（Step 5）", async () => {
        await restoreOverlay();
        await clearLocalCache();

        if (mock) mock.setDelay(400);

        const layout = await getLayout();
        const maxScroll = layout.scrollHeight - layout.innerHeight;
        const start = Math.max(
            0,
            Math.min(
                layout.scrollY,
                maxScroll - layout.innerHeight * 3
            )
        );

        await scrollTo(start);
        await prepareCapture();

        const startLogIndex = pageLogs.length;
        const startScroll = await page.evaluate(() => window.scrollY);
        const autoTranslations = [];
        let lastAutoText = "";

        const collectOverlay = async () => {
            const text = await page.evaluate(() =>
                document.querySelector("#wr-english-overlay")
                    ?.textContent || ""
            ).catch(() => "");

            if (text && text !== lastAutoText) {
                autoTranslations.push(text);
                lastAutoText = text;
            }
        };

        await page.click("#wr-auto-translate-test");

        const deadline = Date.now() + 120000;
        const screenLogCount = () => pageLogs
            .slice(startLogIndex)
            .filter(line => line.includes("连续翻译单屏耗时"))
            .length;

        while (screenLogCount() < 2 && Date.now() < deadline) {
            await collectOverlay();
            await page.waitForTimeout(250);
        }

        await collectOverlay();

        assert.ok(
            screenLogCount() >= 2,
            `真实自动翻译未完成两屏：${screenLogCount()}`
        );

        const autoText = await page.textContent(
            "#wr-auto-translate-test"
        );

        assert.equal(autoText, "停",
            "真实连续翻译按钮未进入运行状态");

        await page.click("#wr-auto-translate-test");

        await page.waitForFunction(
            () => document.querySelector("#wr-auto-translate-test")
                ?.textContent === "连",
            null,
            { timeout: 30000 }
        );

        const endScroll = await page.evaluate(() => window.scrollY);
        const screens = screenLogCount();
        const contextLogs = pageLogs
            .slice(startLogIndex)
            .filter(line => line.includes("翻译上下文："));

        assert.ok(screens >= 2,
            `真实自动翻译屏数不足：${screens}`);
        assert.ok(contextLogs.length >= 2,
            "真实自动翻译上下文日志不足 2 条");
        assert.match(contextLogs[1], /已使用上一屏/,
            "真实自动翻译第二屏未携带上下文");

        if (!mock) {
            fs.writeFileSync(
                path.join(ARTIFACT_DIR, "auto-review-real.json"),
                JSON.stringify(autoTranslations, null, 2)
            );
        }

        assert.ok(
            endScroll > startScroll + 100,
            `真实自动滚动未推进：${startScroll} -> ${endScroll}`
        );

        if (await page.$("#wr-english-overlay")) {
            await page.click("#wr-translate-test");
            await page.waitForSelector("#wr-english-overlay", {
                state: "detached",
                timeout: 10000
            });
        }

        return `${screens} 屏，滚动 ` +
            `${Math.round(endScroll - startScroll)}px`;
    });
}

async function main() {
    if (TARGET === "weread") {
        assert.ok(process.env.WR_READER_URL,
            "真实站点测试需要 WR_READER_URL");
    }

    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

    let token;

    if (USE_REAL_BACKEND) {
        token = process.env.WR_LOCAL_TOKEN;

        assert.ok(token && TOKEN_PATTERN.test(token),
            "WR_USE_REAL_BACKEND=1 时需要有效的 WR_LOCAL_TOKEN");

        const health = await fetch("http://127.0.0.1:8765/health")
            .catch(() => null);

        assert.ok(health?.ok,
            "真实后端未启动，请先运行 uvicorn server:app");
    } else {
        token = crypto.randomBytes(32).toString("hex");
        mock = await startMockServer({ token, delayMs: 400 });
        log("mock 翻译服务已启动：127.0.0.1:8765（Token 不打印）");
    }

    context = await chromium.launchPersistentContext(
        PROFILE_DIR,
        launchOptions()
    );

    const watchPage = currentPage => {
        currentPage.on("console", message => {
            const text = message.text();

            pageLogs.push(`[${message.type()}] ${text}`);

            if (text.includes("[WR-EN]")) {
                log("页面日志：", text);
            }
        });

        currentPage.on("pageerror", error => {
            pageLogs.push(`[pageerror] ${error.message}`);
        });

        currentPage.on("dialog", dialog => {
            pageLogs.push(`[dialog:${dialog.type()}] ${dialog.message()}`);
            dialog.dismiss().catch(() => {});
        });
    };

    context.on("page", watchPage);

    page = context.pages()[0] || await context.newPage();
    watchPage(page);

    if (TARGET === "fixture") {
        await page.route("**/*", route => {
            const url = route.request().url();

            if (url.startsWith("https://weread.qq.com/web/reader/")) {
                return route.fulfill({
                    status: 200,
                    contentType: "text/html; charset=utf-8",
                    body: FIXTURE_HTML
                });
            }

            return route.fulfill({
                status: 404,
                contentType: "text/plain",
                body: "fixture only"
            });
        });
    }

    const worker = await injectToken(context, token);
    extensionId = new URL(worker.url()).host;

    if (process.env.WR_KEEP_CACHE !== "1") {
        await clearLocalCache();
    }

    await step("Token 与图像大小校验（BUG-003/006）", async () => {
        const script = await worker.evaluate(() => ({
            version: chrome.runtime.getManifest().version,
            hasTokenCheck: translateImage.toString()
                .includes("TOKEN_PATTERN"),
            hasErrorParser: translateImage.toString()
                .includes("readErrorMessage"),
            hasBackendProfile: typeof getBackendProfile === "function",
            hasProfileThinking: typeof getBackendProfile === "function" &&
                getBackendProfile.toString().includes("data.thinking")
        }));
        const expectedVersion = JSON.parse(fs.readFileSync(
            path.join(ROOT, "extension", "manifest.json"),
            "utf8"
        )).version;

        assert.equal(
            script.version,
            expectedVersion,
            `测试浏览器扩展版本过旧` +
            `（加载 ${script.version}，磁盘 ${expectedVersion}），` +
            `请重载扩展后重新启动测试浏览器`
        );

        assert.ok(
            script.hasTokenCheck,
            `测试浏览器 Service Worker 版本过旧` +
            `（manifest ${script.version}），` +
            `请重载扩展后重新启动测试浏览器`
        );

        assert.ok(
            script.hasErrorParser,
            `测试浏览器 Service Worker 缺少错误解析逻辑` +
            `（manifest ${script.version}），` +
            `请重载扩展后重新启动测试浏览器`
        );

        assert.ok(
            script.hasBackendProfile,
            `测试浏览器 Service Worker 缺少配置指纹逻辑` +
            `（manifest ${script.version}），` +
            `请重载扩展后重新启动测试浏览器`
        );

        assert.ok(
            script.hasProfileThinking,
            `测试浏览器 Service Worker 的配置指纹缺少 thinking` +
            `（manifest ${script.version}），` +
            `请重载扩展后重新启动测试浏览器`
        );

        const result = await worker.evaluate(async () => {
            const { localToken } =
                await chrome.storage.session.get("localToken");
            const output = {};

            // 模拟历史上把中文占位符写入 Token 的场景
            await chrome.storage.session.set({
                localToken: "中文占位符"
            });

            try {
                await translateImage("data:image/png;base64,AAAA");
                output.invalidToken = "未报错";
            } catch (error) {
                output.invalidToken = error.message;
            }

            await chrome.storage.session.set({ localToken });

            const oversized =
                "data:image/png;base64," + "A".repeat(6900001);

            try {
                await translateImage(oversized);
                output.oversized = "未报错";
            } catch (error) {
                output.oversized = error.message;
            }

            return output;
        });

        assert.match(result.invalidToken, /令牌格式无效/);
        assert.match(result.oversized, /图像过大/);

        return `invalidToken="${result.invalidToken}"；` +
            `oversized="${result.oversized}"`;
    });

    log(`目标：${TARGET}，后端：${USE_REAL_BACKEND ? "真实" : "mock"}`);

    if (TARGET === "fixture") {
        await runFixtureTests();
    } else {
        await runWereadTests();
    }
}

try {
    await main();
} catch (error) {
    log("回归测试中止：", error.message);

    if (page && !page.isClosed()) {
        const failurePath = path.join(ARTIFACT_DIR, "failure.png");

        await page.screenshot({ path: failurePath, fullPage: false })
            .catch(() => {});
        log("失败截图：", failurePath);
    }

    if (pageLogs.length) {
        log("页面日志（末尾 20 条）：");
        console.log(pageLogs.slice(-20).join("\n"));
    }
} finally {
    const failed = results.filter(result => !result.ok);

    log(`结果：${results.length - failed.length}/${results.length} 项通过`);

    for (const result of failed) {
        log(`  FAIL ${result.name}：${result.error}`);
    }

    await context?.close().catch(() => {});
    await mock?.close().catch(() => {});

    process.exit(failed.length ? 1 : 0);
}
