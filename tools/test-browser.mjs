// 项目专用 Playwright 测试浏览器。
// 使用独立持久化配置目录，不影响日常 Chrome。
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import {
    PROFILE_DIR,
    READER_URL_PATTERN,
    TOKEN_PATTERN,
    getServiceWorker,
    launchOptions
} from "./browser-config.mjs";

const mode = process.argv.includes("--check") ? "check" : "open";
const READER_URL_FILE = path.join(PROFILE_DIR, "last-reader-url.txt");

function log(...values) {
    console.log("[test-browser]", ...values);
}

fs.mkdirSync(PROFILE_DIR, { recursive: true });

const context = await chromium.launchPersistentContext(
    PROFILE_DIR,
    launchOptions()
);

context.on("page", page => {
    page.on("framenavigated", frame => {
        if (frame !== page.mainFrame()) return;

        const url = frame.url();

        if (READER_URL_PATTERN.test(url)) {
            fs.writeFileSync(READER_URL_FILE, url);
            log("当前阅读页：", url);
        }
    });

    page.on("console", message => {
        const text = message.text();

        if (text.includes("[WR-EN]")) {
            log("页面日志：", text);
        }
    });

    page.on("pageerror", error => {
        log("页面错误：", error.message);
    });
});

context.on("close", () => {
    log("浏览器已关闭");
    process.exit(0);
});

try {
    const worker = await getServiceWorker(context);
    const extensionId = new URL(worker.url()).host;
    const version = await worker.evaluate(
        () => chrome.runtime.getManifest().version
    );

    log(`扩展已加载：id=${extensionId} version=${version}`);

    const token = process.env.WR_LOCAL_TOKEN;

    if (token) {
        if (!TOKEN_PATTERN.test(token)) {
            throw new Error("WR_LOCAL_TOKEN 必须是 64 位小写十六进制");
        }

        await worker.evaluate(
            value => chrome.storage.session.set({ localToken: value }),
            token
        );
        log("已向测试浏览器注入 WR_LOCAL_TOKEN（内容不打印）");
    }

    const page = context.pages()[0] || await context.newPage();

    await page.goto("https://weread.qq.com/", {
        waitUntil: "domcontentloaded",
        timeout: 30000
    });

    if (mode === "check") {
        log("页面标题：", await page.title());
        log("测试浏览器检查通过", `扩展 v${version}`, extensionId);
        await context.close();
        process.exit(0);
    }

    log("测试浏览器已打开，可登录微信读书并打开一本书。");
    log("登录状态保存在", PROFILE_DIR);
    log("关闭浏览器窗口即可退出。");
} catch (error) {
    console.error("[test-browser] 启动失败：", error.message);
    await context.close().catch(() => {});
    process.exit(1);
}
