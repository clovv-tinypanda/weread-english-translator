// 回归测试专用的本地 mock 翻译服务。
// 只实现 /health 与 /translate，不参与正式运行。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { ARTIFACT_DIR } from "./browser-config.mjs";

const PNG_SIGNATURE = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
]);

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function multipartField(body, name) {
    const marker = Buffer.from(`name="${name}"`);
    const markerIndex = body.indexOf(marker);

    if (markerIndex < 0) return "";

    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), markerIndex);

    if (headerEnd < 0) return "";

    const start = headerEnd + 4;
    const end = body.indexOf(Buffer.from("\r\n--"), start);

    if (end < 0) return "";

    return body.subarray(start, end).toString("utf8");
}

function json(response, status, payload) {
    const body = JSON.stringify(payload);

    response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "https://weread.qq.com",
        "content-length": Buffer.byteLength(body)
    });
    response.end(body);
}

export async function startMockServer({ token, delayMs = 400 } = {}) {
    if (!token) throw new Error("mock server 需要 token");

    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

    let currentDelay = delayMs;
    let currentFailure = null;
    let currentHealth = {
        status: "ok",
        ocr: "mock",
        translator: "mock-model",
        provider: "mock",
        thinking: "auto",
        prompt_version: 1
    };
    const requests = [];
    let sequence = 0;

    const server = http.createServer(async (request, response) => {
        if (request.method === "GET" && request.url === "/health") {
            json(response, 200, currentHealth);
            return;
        }

        if (request.method === "OPTIONS") {
            response.writeHead(204, {
                "access-control-allow-origin": "https://weread.qq.com",
                "access-control-allow-methods": "GET, POST",
                "access-control-allow-headers": "Authorization, Content-Type"
            });
            response.end();
            return;
        }

        if (request.method !== "POST" || request.url !== "/translate") {
            json(response, 404, {
                detail: { code: "not_found", message: "接口不存在" }
            });
            return;
        }

        if (request.headers.authorization !== `Bearer ${token}`) {
            json(response, 401, {
                detail: {
                    code: "local_token_invalid",
                    message: "本地服务访问令牌无效"
                }
            });
            return;
        }

        const chunks = [];
        let total = 0;

        for await (const chunk of request) {
            total += chunk.length;
            chunks.push(chunk);

            if (total > 10 * 1024 * 1024) {
                json(response, 413, {
                    detail: {
                        code: "image_too_large",
                        message: "图像过大（上限约 5MB）"
                    }
                });
                return;
            }
        }

        const body = Buffer.concat(chunks);

        // 失败注入等请求体读取完成后再返回，避免浏览器侧收到连接重置。
        if (currentFailure) {
            json(response, currentFailure.status, {
                detail: {
                    code: currentFailure.code,
                    message: currentFailure.message
                }
            });
            return;
        }

        const pngStart = body.indexOf(PNG_SIGNATURE);

        if (pngStart < 0) {
            json(response, 415, {
                detail: {
                    code: "image_type_invalid",
                    message: "需要 PNG 图像"
                }
            });
            return;
        }

        const width = body.readUInt32BE(pngStart + 16);
        const height = body.readUInt32BE(pngStart + 20);
        const iend = body.indexOf(Buffer.from("IEND"), pngStart);
        const pngEnd = iend >= 0 ? iend + 8 : body.length;
        const png = body.subarray(pngStart, pngEnd);
        const name = `capture-${Date.now()}-${sequence += 1}.png`;

        fs.writeFileSync(path.join(ARTIFACT_DIR, name), png);

        const previousSource =
            multipartField(body, "previous_source");
        const previousTranslation =
            multipartField(body, "previous_translation");
        const contextUsed = Boolean(
            previousSource || previousTranslation
        );

        const record = {
            name,
            width,
            height,
            bytes: png.length,
            previousSource,
            previousTranslation,
            contextUsed,
            at: Date.now()
        };

        requests.push(record);

        await sleep(currentDelay);

        json(response, 200, {
            source: "[mock source]",
            translation: "MOCK TRANSLATION OK",
            context_used: contextUsed,
            context_trimmed_chars: 0,
            performance: {
                ocr_seconds: currentDelay / 1000,
                translation_seconds: 0,
                total_seconds: currentDelay / 1000,
                input_tokens: 0,
                output_tokens: 0
            }
        });
    });

    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(8765, "127.0.0.1", resolve);
    });

    return {
        server,
        requests,
        setDelay(ms) {
            currentDelay = ms;
        },
        setHealth(health) {
            currentHealth = { ...currentHealth, ...health };
        },
        setFailure(failure) {
            currentFailure = failure;
        },
        clearFailure() {
            currentFailure = null;
        },
        async close() {
            await new Promise(resolve => server.close(resolve));
        }
    };
}
