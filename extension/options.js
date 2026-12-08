const CACHE_PREFIX = "wr-cache-";
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const DEFAULT_SETTINGS = {
    overlayTheme: "auto",
    manualSessionTtlSeconds: 120
};

const $ = id => document.getElementById(id);

function setStatus(id, text, kind = "") {
    const element = $(id);

    element.textContent = text;
    element.className = `status ${kind}`.trim();
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;

    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

async function loadVersion() {
    $("version").textContent =
        `v${chrome.runtime.getManifest().version}`;
}

async function loadTokenStatus() {
    const { localToken } =
        await chrome.storage.session.get("localToken");

    if (localToken && TOKEN_PATTERN.test(localToken)) {
        setStatus("token-status", "已配置（64 位）");
    } else if (localToken) {
        setStatus(
            "token-status",
            "已配置但格式异常，请重新保存",
            "error"
        );
    } else {
        setStatus("token-status", "未配置");
    }
}

async function saveToken() {
    const value = $("token").value.trim();

    if (!TOKEN_PATTERN.test(value)) {
        setStatus(
            "token-status",
            "格式无效：需要 64 位小写十六进制",
            "error"
        );
        return;
    }

    await chrome.storage.session.set({ localToken: value });
    $("token").value = "";
    setStatus(
        "token-status",
        "已保存（当前浏览器会话）",
        "ok"
    );
}

async function clearToken() {
    await chrome.storage.session.remove("localToken");
    $("token").value = "";
    setStatus("token-status", "已清除", "ok");
}

async function checkHealth() {
    setStatus("health-status", "正在连接…");

    try {
        const response = await fetch(
            "http://127.0.0.1:8765/health",
            { cache: "no-store" }
        );

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();
        const threads = data.ocr_threads
            ? ` / ${data.ocr_threads} 线程`
            : "";

        setStatus(
            "health-status",
            `已连接：${data.ocr} / ${data.translator}${threads}`,
            "ok"
        );
    } catch (error) {
        setStatus(
            "health-status",
            `无法连接本地服务：${error.message}`,
            "error"
        );
    }
}

async function getCacheEntries() {
    const all = await chrome.storage.local.get(null);

    return Object.entries(all)
        .filter(([key]) => key.startsWith(CACHE_PREFIX));
}

async function loadCache() {
    const entries = await getCacheEntries();
    const bytes = entries.reduce(
        (sum, [key, value]) =>
            sum + key.length + JSON.stringify(value).length,
        0
    );

    $("cache-summary").textContent = entries.length
        ? `${entries.length} 条 / 约 ${formatBytes(bytes)}`
        : "缓存为空";
}

async function clearCache() {
    const entries = await getCacheEntries();
    const keys = entries.map(([key]) => key);

    if (keys.length) {
        await chrome.storage.local.remove(keys);
    }

    await loadCache();
    setStatus("cache-status", "已清空译文缓存", "ok");
}

async function loadSettings() {
    const { wrSettings } =
        await chrome.storage.local.get("wrSettings");
    const settings = {
        ...DEFAULT_SETTINGS,
        ...(wrSettings || {})
    };

    $("overlay-theme").value = settings.overlayTheme;
    $("session-ttl").value =
        String(settings.manualSessionTtlSeconds);
}

async function saveSettings() {
    const settings = {
        overlayTheme: $("overlay-theme").value,
        manualSessionTtlSeconds: Number($("session-ttl").value)
    };

    await chrome.storage.local.set({ wrSettings: settings });
    setStatus("settings-status", "已保存", "ok");
}

document.addEventListener("DOMContentLoaded", async () => {
    $("save-token").addEventListener("click", saveToken);
    $("clear-token").addEventListener("click", clearToken);
    $("check-health").addEventListener("click", checkHealth);
    $("refresh-cache").addEventListener("click", loadCache);
    $("clear-cache").addEventListener("click", clearCache);
    $("overlay-theme").addEventListener("change", saveSettings);
    $("session-ttl").addEventListener("change", saveSettings);

    await loadVersion();

    await Promise.all([
        loadTokenStatus(),
        loadCache(),
        loadSettings()
    ]);
});
