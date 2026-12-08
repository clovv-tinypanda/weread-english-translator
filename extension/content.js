(() => {
    const VERSION = chrome.runtime.getManifest().version;

    // 正文容器候选，按优先级排列
    const CONTAINER_SELECTORS = [
        ".renderTargetContent",
        ".renderTargetContainer",
        ".readerChapterContent",
        ".readerContent"
    ];

    // 滚动位移阈值，低于该值视为亚像素抖动
    const SCROLL_TOLERANCE = 4;

    // 可视正文最小边长，过小的交集视为无效
    const MIN_VISIBLE_PX = 24;

    const IDLE_TITLE = `翻译当前可见正文（v${VERSION}）`;
    const AUTO_TITLE = `连续翻译（自动滚动，v${VERSION}）`;
    const AUTO_STOP_TITLE = "停止连续翻译";
    const MAX_AUTO_SCREENS = 30;

    const CACHE_PREFIX = "wr-cache-v2:";
    const CACHE_KEY_PREFIX = "wr-cache-";
    const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
    const MAX_CACHE_ENTRIES = 300;

    let cacheWrites = 0;
    let manualSession = null;
    let manualSessionTimer = null;

    let busy = false;
    let activeOverlay = null;
    let resizeObserver = null;
    let watchedElement = null;
    let containerScrollHandler = null;

    let autoRunning = false;
    let autoScrolling = false;
    let autoSession = null;

    // 上一屏的 OCR 与译文，仅保存在页面内存中，用于跨屏连续性。
    let lastContext = null;

    const DEFAULT_SETTINGS = {
        overlayTheme: "auto",
        manualSessionTtlSeconds: 120
    };

    let settings = { ...DEFAULT_SETTINGS };

    async function loadSettings() {
        try {
            const stored =
                await chrome.storage.local.get("wrSettings");

            settings = {
                ...DEFAULT_SETTINGS,
                ...(stored.wrSettings || {})
            };
        } catch {
            settings = { ...DEFAULT_SETTINGS };
        }
    }

    chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" || !changes.wrSettings) return;

        settings = {
            ...DEFAULT_SETTINGS,
            ...(changes.wrSettings.newValue || {})
        };

        if (manualSession) {
            touchManualSession();
        }

        const overlay = document.querySelector("#wr-english-overlay");

        if (overlay && watchedElement) {
            const theme = getOverlayTheme(watchedElement);

            overlay.style.background = theme.background;
            overlay.style.color = theme.color;
        }
    });

    loadSettings();

    document.querySelector("#wr-translate-test")?.remove();
    document.querySelector("#wr-auto-translate-test")?.remove();
    document.querySelector("#wr-capture-status")?.remove();
    document.querySelector("#wr-english-overlay")?.remove();
    document.querySelector("#wr-translate-notice")?.remove();

    const button = document.createElement("button");
    button.id = "wr-translate-test";
    button.textContent = "译";
    button.title = IDLE_TITLE;

    Object.assign(button.style, {
        position: "fixed",
        right: "24px",
        top: "35%",
        width: "48px",
        height: "48px",
        borderRadius: "50%",
        border: "none",
        background: "#0099ee",
        color: "#ffffff",
        fontSize: "20px",
        cursor: "pointer",
        zIndex: "99999"
    });

    const autoButton = document.createElement("button");
    autoButton.id = "wr-auto-translate-test";
    autoButton.textContent = "连";
    autoButton.title = AUTO_TITLE;

    Object.assign(autoButton.style, {
        position: "fixed",
        right: "24px",
        top: "calc(35% + 60px)",
        width: "48px",
        height: "48px",
        borderRadius: "50%",
        border: "none",
        background: "#20a060",
        color: "#ffffff",
        fontSize: "20px",
        cursor: "pointer",
        zIndex: "99999"
    });

    const captureStatus = document.createElement("button");
    captureStatus.id = "wr-capture-status";
    captureStatus.textContent = "停止共享";
    captureStatus.title = "屏幕共享会话进行中，点击停止";

    Object.assign(captureStatus.style, {
        position: "fixed",
        right: "24px",
        top: "calc(35% + 120px)",
        width: "80px",
        height: "32px",
        borderRadius: "16px",
        border: "none",
        background: "#20a060",
        color: "#ffffff",
        fontSize: "13px",
        cursor: "pointer",
        zIndex: "99999",
        display: "none"
    });

    // 微信读书内置 debugger 反调试，阅读页打开 DevTools 会暂停脚本。
    // 因此诊断信息同时转发到扩展 Service Worker 控制台。
    function report(...values) {
        console.log("[WR-EN]", ...values);

        try {
            const message = values
                .map(value => typeof value === "string"
                    ? value
                    : JSON.stringify(value))
                .join(" ");

            chrome.runtime.sendMessage({
                type: "CONTENT_LOG",
                message
            })?.catch?.(() => {});
        } catch {
            // 消息通道不可用时忽略，不影响主流程
        }
    }

    // 页内非阻塞提示，替代 alert
    function notify(message) {
        document.querySelector("#wr-translate-notice")?.remove();

        const notice = document.createElement("div");
        notice.id = "wr-translate-notice";
        notice.textContent = message;

        Object.assign(notice.style, {
            position: "fixed",
            left: "50%",
            bottom: "48px",
            transform: "translateX(-50%)",
            maxWidth: "60vw",
            padding: "10px 18px",
            borderRadius: "6px",
            background: "rgba(32, 32, 32, 0.92)",
            color: "#ffffff",
            fontFamily: "system-ui, sans-serif",
            fontSize: "14px",
            lineHeight: "1.5",
            zIndex: "99995",
            cursor: "pointer"
        });

        const dismiss = () => notice.remove();

        notice.onclick = dismiss;
        document.body.appendChild(notice);
        setTimeout(dismiss, 4000);
    }

    // 顶部导航栏实际遮挡高度，仅在自身可见时生效
    function getVisibleTopBarBottom() {
        const header = document.querySelector(".readerTopBar");

        if (!header) return 0;

        const style = getComputedStyle(header);

        if (style.display === "none" || style.visibility === "hidden") {
            return 0;
        }

        const rect = header.getBoundingClientRect();

        if (rect.height <= 0 || rect.bottom <= 0) return 0;

        return Math.min(rect.bottom, window.innerHeight);
    }

    // 定位当前可见正文：多容器求交，取可见面积最大者
    function getBounds() {
        const viewportWidth = document.documentElement.clientWidth;
        const viewportHeight = window.innerHeight;
        const visibleTop = getVisibleTopBarBottom();

        for (const selector of CONTAINER_SELECTORS) {
            const elements = [...document.querySelectorAll(selector)];
            const candidates = [];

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

                if (width < MIN_VISIBLE_PX || height < MIN_VISIBLE_PX) {
                    continue;
                }

                candidates.push({
                    element,
                    bounds: { x: left, y: top, width, height },
                    elementRect: {
                        x: rect.left,
                        y: rect.top,
                        width: rect.width,
                        height: rect.height
                    },
                    scrollTop: element.scrollTop,
                    area: width * height
                });
            }

            if (!candidates.length) continue;

            const best = candidates.reduce(
                (a, b) => (b.area > a.area ? b : a)
            );

            return {
                element: best.element,
                selector,
                bounds: best.bounds,
                elementRect: best.elementRect,
                scrollTop: best.scrollTop,
                visibleTop
            };
        }

        if (!document.querySelector(CONTAINER_SELECTORS.join(","))) {
            throw new Error("未找到正文容器");
        }

        throw new Error("正文不在当前可视区域");
    }

    function layoutKey() {
        return location.pathname + location.search;
    }

    async function getBackendProfile() {
        try {
            const result = await chrome.runtime.sendMessage({
                type: "GET_BACKEND_PROFILE"
            });

            return result?.fingerprint || "unknown";
        } catch {
            return "unknown";
        }
    }

    async function makeCacheKey(bounds) {
        const profile = await getBackendProfile();

        return CACHE_PREFIX + [
            profile,
            layoutKey(),
            Math.round(window.scrollY),
            window.innerWidth,
            window.innerHeight,
            Math.round(bounds.x),
            Math.round(bounds.y),
            Math.round(bounds.width),
            Math.round(bounds.height)
        ].join("|");
    }

    async function readCache(key) {
        try {
            const result = await chrome.storage.local.get(key);
            const entry = result[key];

            if (!entry) return null;

            if (Date.now() - (entry.at || 0) > CACHE_TTL_MS) {
                await chrome.storage.local.remove(key);
                return null;
            }

            entry.at = Date.now();
            await chrome.storage.local.set({ [key]: entry });

            return { key, entry };
        } catch {
            return null;
        }
    }

    async function pruneCache() {
        try {
            const all = await chrome.storage.local.get(null);
            const entries = Object.entries(all)
                .filter(([key]) => key.startsWith(CACHE_KEY_PREFIX))
                .sort(
                    (a, b) => (a[1].at || 0) - (b[1].at || 0)
                );

            if (entries.length <= MAX_CACHE_ENTRIES) return;

            const remove = entries
                .slice(0, entries.length - MAX_CACHE_ENTRIES)
                .map(([key]) => key);

            await chrome.storage.local.remove(remove);
        } catch {
            // 缓存清理失败不影响翻译
        }
    }

    async function writeCache(key, entry) {
        try {
            await chrome.storage.local.set({ [key]: entry });

            cacheWrites += 1;

            if (cacheWrites % 10 === 0) {
                await pruneCache();
            }
        } catch {
            // 缓存写入失败不影响翻译
        }
    }

    // 仅当本次截图与上一屏同章节、向下滚动且距离不超过两屏时，
    // 才把上一屏内容作为连续性上下文。
    function getPreviousContext(capture) {
        if (!lastContext) return null;
        if (lastContext.url !== capture.url) return null;

        const delta = capture.scrollY - lastContext.scrollY;

        if (delta <= SCROLL_TOLERANCE) return null;
        if (delta > capture.viewportHeight * 2) return null;

        return lastContext;
    }

    function sampleLayout() {
        try {
            return {
                scrollY: window.scrollY,
                bounds: getBounds().bounds
            };
        } catch {
            return null;
        }
    }

    function layoutDelta(a, b) {
        if (!a || !b) return Infinity;

        return Math.max(
            Math.abs(a.scrollY - b.scrollY),
            Math.abs(a.bounds.x - b.bounds.x),
            Math.abs(a.bounds.y - b.bounds.y),
            Math.abs(a.bounds.width - b.bounds.width),
            Math.abs(a.bounds.height - b.bounds.height)
        );
    }

    // 授权期间布局可能重排，截图前等待布局稳定
    async function waitForStableLayout() {
        const deadline = performance.now() + 1000;

        let previous = sampleLayout();

        while (performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 150));

            const current = sampleLayout();

            if (layoutDelta(previous, current) <= 2) return;

            previous = current;
        }
    }

    // 打开一次屏幕捕获会话，连续翻译期间复用同一授权流。
    function captureErrorMessage(error) {
        switch (error?.name) {
            case "NotAllowedError":
            case "PermissionDeniedError":
                return "未获得屏幕共享授权，请重试并选择当前微信读书标签页";
            case "NotFoundError":
                return "未找到可共享的标签页，请确认当前页面可见";
            case "NotReadableError":
                return "无法读取屏幕画面，请重试";
            case "AbortError":
                return "屏幕共享已取消";
            case "SecurityError":
                return "当前页面不允许屏幕共享";
            default:
                return error?.message || "屏幕捕获失败";
        }
    }

    async function openCaptureSession() {
        if (
            !navigator.mediaDevices ||
            typeof navigator.mediaDevices.getDisplayMedia !== "function"
        ) {
            throw new Error("当前浏览器不支持屏幕共享");
        }

        let stream;

        try {
            stream = await navigator.mediaDevices.getDisplayMedia({
                video: true,
                audio: false,
                preferCurrentTab: true
            });
        } catch (error) {
            throw new Error(captureErrorMessage(error));
        }

        const track = stream.getVideoTracks()[0];

        report("捕获：授权完成", track.getSettings());

        if (track.getSettings().displaySurface !== "browser") {
            stream.getTracks().forEach(t => t.stop());
            throw new Error("请选择当前微信读书标签页");
        }

        if (typeof ImageCapture === "undefined") {
            stream.getTracks().forEach(t => t.stop());
            throw new Error("当前浏览器不支持图像捕获");
        }

        return {
            stream,
            track,
            imageCapture: new ImageCapture(track),
            stop() {
                stream.getTracks().forEach(t => t.stop());
            }
        };
    }

    function showCaptureStatus() {
        captureStatus.style.display = "block";
    }

    function hideCaptureStatus() {
        captureStatus.style.display = "none";
    }

    function touchManualSession() {
        if (manualSessionTimer) {
            clearTimeout(manualSessionTimer);
        }

        const ttlSeconds = Math.max(
            30,
            Number(settings.manualSessionTtlSeconds) || 120
        );

        manualSessionTimer = setTimeout(() => {
            report("捕获：手动共享会话超时");
            stopManualSession();
        }, ttlSeconds * 1000);
    }

    function stopManualSession() {
        if (manualSessionTimer) {
            clearTimeout(manualSessionTimer);
            manualSessionTimer = null;
        }

        manualSession?.stop();
        manualSession = null;
        hideCaptureStatus();
    }

    async function getManualSession() {
        if (manualSession && manualSession.track.readyState === "live") {
            touchManualSession();
            showCaptureStatus();
            return manualSession;
        }

        stopManualSession();

        const session = await openCaptureSession();

        manualSession = session;

        session.track.addEventListener("ended", () => {
            if (manualSession === session) {
                report("捕获：屏幕共享已结束");
                stopManualSession();
            }
        }, { once: true });

        touchManualSession();
        showCaptureStatus();
        report("捕获：手动共享会话已建立");

        return session;
    }

    // 捕获一帧。传入 session 时复用已有授权流，否则单次授权后释放。
    async function capturePage(session) {
        document.querySelector("#wr-translate-notice")?.remove();

        const captureSession = session || await openCaptureSession();
        const ownsSession = !session;
        const overlay = document.querySelector("#wr-english-overlay");

        try {
            if (captureSession.track.readyState !== "live") {
                throw new Error("屏幕共享已结束，请重新授权");
            }

            await waitForStableLayout();

            const {
                bounds,
                selector,
                element,
                elementRect,
                scrollTop,
                visibleTop
            } = getBounds();

            // 连续翻译时保留上一屏译文供阅读；
            // 仅在取帧瞬间隐藏覆盖层，避免截图截到英文。
            if (overlay) {
                overlay.style.visibility = "hidden";
                await new Promise(resolve => setTimeout(resolve, 100));
            }

            // 直接从屏幕流读取一帧，避免 video 元素首帧回调偶发不触发。
            const frame = await Promise.race([
                captureSession.imageCapture.grabFrame(),
                new Promise((resolve, reject) => {
                    setTimeout(
                        () => reject(new Error("图像尚未就绪，请重试")),
                        5000
                    );
                })
            ]);

            const frameWidth = frame.width;
            const frameHeight = frame.height;
            const scaleX = frameWidth / window.innerWidth;
            const scaleY = frameHeight / window.innerHeight;

            const canvas = document.createElement("canvas");

            canvas.width = Math.round(bounds.width * scaleX);
            canvas.height = Math.round(bounds.height * scaleY);

            if (canvas.width < 1 || canvas.height < 1) {
                frame.close?.();
                throw new Error("正文区域过小，无法截图");
            }

            const ctx = canvas.getContext("2d");

            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            ctx.drawImage(
                frame,
                bounds.x * scaleX,
                bounds.y * scaleY,
                bounds.width * scaleX,
                bounds.height * scaleY,
                0,
                0,
                canvas.width,
                canvas.height
            );

            frame.close?.();

            report("捕获：帧已获取", {
                width: frameWidth,
                height: frameHeight,
                screenshot: `${canvas.width}x${canvas.height}`
            });

            report("正文定位：", selector, bounds);

            return {
                image: canvas.toDataURL("image/png"),
                bounds,
                selector,
                element,
                elementRect,
                scrollTop,
                visibleTop,
                scrollY: window.scrollY,
                viewportWidth: window.innerWidth,
                viewportHeight: window.innerHeight,
                url: layoutKey()
            };
        } finally {
            if (overlay) overlay.style.visibility = "visible";
            if (ownsSession) captureSession.stop();
        }
    }

    function parseRgbColor(value) {
        const match = value.match(/rgba?\(([^)]+)\)/);

        if (!match) return null;

        const parts = match[1]
            .split(",")
            .map(part => Number.parseFloat(part.trim()));

        if (parts.length < 3 || parts.some(Number.isNaN)) {
            return null;
        }

        return {
            r: parts[0],
            g: parts[1],
            b: parts[2],
            a: parts.length > 3 ? parts[3] : 1
        };
    }

    function relativeLuminance(color) {
        const channel = value => {
            const c = value / 255;
            return c <= 0.03928
                ? c / 12.92
                : Math.pow((c + 0.055) / 1.055, 2.4);
        };

        return 0.2126 * channel(color.r) +
            0.7152 * channel(color.g) +
            0.0722 * channel(color.b);
    }

    function findOpaqueBackground(element) {
        let current = element;

        while (current) {
            const color = parseRgbColor(
                getComputedStyle(current).backgroundColor
            );

            if (color && color.a > 0.5) return color;

            current = current.parentElement;
        }

        return null;
    }

    function getOverlayTheme(element) {
        if (settings.overlayTheme === "dark") {
            return { background: "#262628", color: "#d0d3d8" };
        }

        if (settings.overlayTheme === "light") {
            return { background: "#ffffff", color: "#222222" };
        }

        if (!element) {
            return { background: "#ffffff", color: "#222222" };
        }

        const background = findOpaqueBackground(element);
        const backgroundLuminance = background
            ? relativeLuminance(background)
            : 1;
        const dark = backgroundLuminance < 0.5;
        const fallback = dark
            ? { background: "#262628", color: "#d0d3d8" }
            : { background: "#ffffff", color: "#222222" };

        const backgroundCss = background
            ? `rgb(${Math.round(background.r)}, ` +
              `${Math.round(background.g)}, ${Math.round(background.b)})`
            : fallback.background;

        const text = parseRgbColor(getComputedStyle(element).color);
        let textCss = fallback.color;

        if (text && text.a > 0.5) {
            const textLuminance = relativeLuminance(text);
            const contrast =
                (Math.max(backgroundLuminance, textLuminance) + 0.05) /
                (Math.min(backgroundLuminance, textLuminance) + 0.05);

            if (contrast >= 3) {
                textCss = `rgb(${Math.round(text.r)}, ` +
                    `${Math.round(text.g)}, ${Math.round(text.b)})`;
            }
        }

        return { background: backgroundCss, color: textCss };
    }

    // 英文译文渲染
    function renderTranslation(text, bounds, element) {
        document.querySelector("#wr-english-overlay")?.remove();

        const overlay = document.createElement("div");
        const theme = getOverlayTheme(element);

        overlay.id = "wr-english-overlay";
        overlay.textContent = text;

        Object.assign(overlay.style, {
            position: "fixed",
            left: `${bounds.x}px`,
            top: `${bounds.y}px`,
            width: `${bounds.width}px`,
            height: `${bounds.height}px`,
            background: theme.background,
            color: theme.color,
            fontFamily: "Georgia, serif",
            fontSize: "24px",
            lineHeight: "1.8",
            padding: "24px",
            boxSizing: "border-box",
            whiteSpace: "pre-wrap",
            overflowY: "auto",
            overscrollBehavior: "contain",
            zIndex: "99990"
        });

        document.body.appendChild(overlay);

        button.textContent = "中";
        button.title = "恢复中文原文";
    }

    function stopWatchingContainer() {
        resizeObserver?.disconnect();
        resizeObserver = null;

        if (watchedElement && containerScrollHandler) {
            watchedElement.removeEventListener(
                "scroll",
                containerScrollHandler
            );
        }

        watchedElement = null;
        containerScrollHandler = null;
    }

    // 正文容器重排后旧译文失效
    function watchContainer(element) {
        stopWatchingContainer();

        if (!element || typeof ResizeObserver === "undefined") return;

        const initial = element.getBoundingClientRect();

        resizeObserver = new ResizeObserver(() => {
            if (autoScrolling) return;
            if (!activeOverlay) return;

            const rect = element.getBoundingClientRect();

            if (
                Math.abs(rect.width - initial.width) > 2 ||
                Math.abs(rect.height - initial.height) > 2
            ) {
                restoreOriginal();
            }
        });

        resizeObserver.observe(element);

        watchedElement = element;

        containerScrollHandler = () => {
            if (autoScrolling) return;
            if (!activeOverlay) return;

            if (Math.abs(element.scrollTop - activeOverlay.scrollTop) <=
                SCROLL_TOLERANCE) {
                return;
            }

            restoreOriginal();
        };

        element.addEventListener("scroll", containerScrollHandler, {
            passive: true
        });
    }

    // 恢复中文
    function restoreOriginal() {
        document.querySelector("#wr-english-overlay")?.remove();

        activeOverlay = null;
        stopWatchingContainer();

        button.textContent = "译";
        button.title = IDLE_TITLE;
    }

    window.addEventListener("scroll", () => {
        if (autoScrolling) return;

        if (!activeOverlay) {
            if (lastContext &&
                window.scrollY <
                    lastContext.scrollY - SCROLL_TOLERANCE) {
                lastContext = null;
            }

            return;
        }

        if (Math.abs(window.scrollY - activeOverlay.scrollY) <=
            SCROLL_TOLERANCE) {
            return;
        }

        if (window.scrollY < activeOverlay.scrollY - SCROLL_TOLERANCE) {
            lastContext = null;
        }

        restoreOriginal();
    }, { passive: true });

    window.addEventListener("resize", () => {
        if (autoRunning) return;
        restoreOriginal();
    });

    function applyTranslation(entry, bounds, element, url) {
        renderTranslation(entry.translation, bounds, element);

        lastContext = {
            url,
            scrollY: window.scrollY,
            source: entry.source,
            translation: entry.translation
        };

        activeOverlay = {
            scrollY: window.scrollY,
            scrollTop: element.scrollTop
        };

        watchContainer(element);

        report(
            "翻译上下文：",
            entry.contextUsed ? "已使用上一屏" : "未使用",
            entry.trimmed ? `截断 ${entry.trimmed} 字` : ""
        );
    }

    async function translateCurrentScreen(session, options = {}) {
        const { persistent = false } = options;

        await waitForStableLayout();

        const position = getBounds();
        const cacheKeyValue = await makeCacheKey(position.bounds);
        const cached = await readCache(cacheKeyValue);

        if (cached) {
            applyTranslation(
                cached.entry,
                position.bounds,
                position.element,
                layoutKey()
            );

            report("缓存：命中", cached.entry.source?.length || 0);

            return {
                capture: {
                    bounds: position.bounds,
                    url: layoutKey()
                },
                cached: true,
                bounds: position.bounds
            };
        }

        report("缓存：未命中");

        let captureSession = session;

        if (!captureSession && persistent) {
            captureSession = await getManualSession();
        }

        const capture = await capturePage(captureSession);

        button.textContent = "识";

        const previous = getPreviousContext(capture);

        const result = await chrome.runtime.sendMessage({
            type: "TRANSLATE_IMAGE",
            image: capture.image,
            previousSource: previous?.source || "",
            previousTranslation: previous?.translation || ""
        });

        if (!result?.success) {
            throw new Error(result?.error || "翻译失败");
        }

        const current = getBounds();
        const bounds = current.bounds;
        const capturedRect = capture.elementRect;
        const currentRect = current.elementRect;
        const elementChanged = current.element !== capture.element;

        // 容差随视口高度放宽，尺寸容忍重排引起的一行内变化。
        // 这里比较未裁剪的正文元素矩形，而不是顶部栏裁剪后的 bounds：
        // 顶部栏自动显隐会改变 bounds，但正文和滚动位置没有变化。
        const positionTolerance = Math.max(
            4,
            window.innerHeight * 0.01
        );
        const sizeTolerance = 24;

        const positionChanged =
            Math.abs(window.scrollY - capture.scrollY) >
                positionTolerance ||
            Math.abs(currentRect.x - capturedRect.x) >
                positionTolerance ||
            Math.abs(currentRect.y - capturedRect.y) >
                positionTolerance ||
            Math.abs(current.scrollTop - capture.scrollTop) >
                SCROLL_TOLERANCE;

        const sizeChanged =
            Math.abs(currentRect.width - capturedRect.width) >
                sizeTolerance ||
            Math.abs(currentRect.height - capturedRect.height) >
                sizeTolerance;

        const viewportChanged =
            Math.abs(window.innerWidth - capture.viewportWidth) > 1 ||
            Math.abs(window.innerHeight - capture.viewportHeight) > 1;

        const pageChanged = layoutKey() !== capture.url;

        if (
            positionChanged ||
            sizeChanged ||
            viewportChanged ||
            pageChanged ||
            elementChanged
        ) {
            report("翻译校验失败：", {
                positionChanged,
                sizeChanged,
                viewportChanged,
                pageChanged,
                elementChanged,
                capture: {
                    scrollY: capture.scrollY,
                    scrollTop: capture.scrollTop,
                    elementRect: capture.elementRect,
                    bounds: capture.bounds,
                    visibleTop: capture.visibleTop
                },
                current: {
                    scrollY: window.scrollY,
                    scrollTop: current.scrollTop,
                    elementRect: current.elementRect,
                    bounds: current.bounds,
                    visibleTop: current.visibleTop
                }
            });

            const error = new Error(
                "阅读位置已变化，译文已丢弃，请重新翻译"
            );

            error.code = "position_changed";
            error.details = {
                positionChanged,
                sizeChanged,
                viewportChanged,
                pageChanged,
                elementChanged
            };
            throw error;
        }

        const entry = {
            translation: result.data.translation,
            source: result.data.source,
            contextUsed: result.data.context_used,
            trimmed: result.data.context_trimmed_chars
        };

        applyTranslation(entry, bounds, current.element, capture.url);

        report("翻译性能：", result.data.performance);

        await writeCache(cacheKeyValue, {
            ...entry,
            at: Date.now()
        });

        return { capture, result, bounds, cached: false };
    }

    function scrollToTarget(target) {
        // 避免页面级 scroll-behavior: smooth 让自动滚动在翻译期间继续。
        const root = document.documentElement;
        const previousValue = root.style.getPropertyValue(
            "scroll-behavior"
        );
        const previousPriority = root.style.getPropertyPriority(
            "scroll-behavior"
        );

        root.style.setProperty("scroll-behavior", "auto", "important");

        try {
            window.scrollTo(0, target);
        } finally {
            if (previousValue) {
                root.style.setProperty(
                    "scroll-behavior",
                    previousValue,
                    previousPriority
                );
            } else {
                root.style.removeProperty("scroll-behavior");
            }
        }
    }

    async function waitForScroll(target) {
        const deadline = performance.now() + 1500;

        while (performance.now() < deadline) {
            if (Math.abs(window.scrollY - target) <= 2) return true;

            await new Promise(resolve => setTimeout(resolve, 50));
        }

        await waitForStableLayout();

        return Math.abs(window.scrollY - target) <= 2;
    }

    function stopAutoTranslate() {
        autoRunning = false;
        autoScrolling = false;
        autoSession?.stop();
        autoSession = null;
        busy = false;
        button.disabled = false;
        autoButton.textContent = "连";
        autoButton.title = AUTO_TITLE;

        // 保留最后一屏译文供用户继续阅读；
        // 用户可点击“中”恢复中文。
        if (!document.querySelector("#wr-english-overlay")) {
            button.textContent = "译";
            button.title = IDLE_TITLE;
        }
    }

    // 单屏翻译按钮
    button.onclick = async event => {
        if (!event.isTrusted || busy || autoRunning) return;

        if (document.querySelector("#wr-english-overlay")) {
            restoreOriginal();
            return;
        }

        busy = true;
        button.disabled = true;
        button.textContent = "...";

        const start = performance.now();

        try {
            await translateCurrentScreen(undefined, {
                persistent: true
            });

            report(
                "浏览器总耗时：",
                `${((performance.now() - start) / 1000).toFixed(3)} 秒`
            );
        } catch (error) {
            console.error("翻译失败：", error);
            report("翻译失败：", error.message);
            restoreOriginal();
            notify("翻译失败：" + error.message);
        } finally {
            busy = false;
            button.disabled = autoRunning;

            if (!document.querySelector("#wr-english-overlay")) {
                button.textContent = "译";
            }
        }
    };

    // 连续翻译按钮：一次授权，自动滚动逐屏翻译。
    autoButton.onclick = async event => {
        if (!event.isTrusted) return;

        if (autoRunning) {
            autoRunning = false;
            autoButton.textContent = "停止中";
            return;
        }

        if (busy) return;

        if (document.querySelector("#wr-english-overlay")) {
            restoreOriginal();
        }

        stopManualSession();

        autoRunning = true;
        autoScrolling = true;
        busy = true;
        button.disabled = true;
        autoButton.textContent = "停";
        autoButton.title = AUTO_STOP_TITLE;

        const start = performance.now();
        let screens = 0;

        try {
            autoSession = await openCaptureSession();

            while (autoRunning && screens < MAX_AUTO_SCREENS) {
                const screenStart = performance.now();
                let translation = null;
                let retries = 0;

                // 页面可能在翻译期间被外部滚动（例如阅读进度同步）。
                // 丢弃旧译文，重新定位后再试一次；持续滚动则停止。
                while (autoRunning && !translation) {
                    try {
                        translation =
                            await translateCurrentScreen(autoSession);
                    } catch (error) {
                        if (!autoRunning) break;

                        if (error.code !== "position_changed") {
                            throw error;
                        }

                        if (error.details?.pageChanged) {
                            notify("章节已变化，连续翻译停止");
                            break;
                        }

                        if (retries >= 1) {
                            throw new Error(
                                "页面在翻译期间持续滚动，连续翻译已停止"
                            );
                        }

                        retries += 1;
                        report("连续翻译检测到页面滚动，重新定位");
                        await waitForStableLayout();
                    }
                }

                if (!translation) break;

                const { capture } = translation;

                screens += 1;

                report(
                    "连续翻译单屏耗时：",
                    `${((performance.now() - screenStart) / 1000)
                        .toFixed(3)} 秒`
                );

                if (!autoRunning) break;

                const step = Math.max(
                    80,
                    Math.round(capture.bounds.height * 0.85)
                );
                const before = window.scrollY;
                const target = before + step;

                scrollToTarget(target);
                const reached = await waitForScroll(target);
                const maxScroll = Math.max(
                    0,
                    document.documentElement.scrollHeight -
                        window.innerHeight
                );

                if (
                    window.scrollY <= before + 8 ||
                    (
                        !reached &&
                        target > maxScroll &&
                        window.scrollY >= maxScroll - 2
                    )
                ) {
                    notify(`已到本章末，共翻译 ${screens} 屏`);
                    break;
                }

                if (!reached) {
                    notify(
                        "页面滚动未完成，连续翻译已停止"
                    );
                    break;
                }

                if (layoutKey() !== capture.url) {
                    notify(
                        `章节已变化，连续翻译停止（${screens} 屏）`
                    );
                    break;
                }
            }

            if (screens >= MAX_AUTO_SCREENS) {
                notify(
                    `已达到 ${MAX_AUTO_SCREENS} 屏上限，连续翻译停止`
                );
            }

            report(
                "连续翻译总耗时：",
                `${((performance.now() - start) / 1000).toFixed(3)} 秒，` +
                `${screens} 屏`
            );
        } catch (error) {
            console.error("连续翻译失败：", error);
            report("连续翻译失败：", error.message);
            notify("连续翻译失败：" + error.message);
        } finally {
            stopAutoTranslate();
        }
    };

    captureStatus.onclick = event => {
        if (!event.isTrusted) return;

        stopManualSession();
        notify("已停止屏幕共享");
    };

    document.body.appendChild(button);
    document.body.appendChild(autoButton);
    document.body.appendChild(captureStatus);

    report(`WeRead English Translator v${VERSION} 已加载`);
})();
