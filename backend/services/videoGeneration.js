'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const axios = require('axios');
const fs = require('fs-extra');

const VIDEO_MODEL_ID_PATTERN = /(seedance|sora|vidu|kling|wan\d|minimax-h3|cogvideo|hailuo|runway|luma|pika|veo|flashvsr|video)/i;
const RETRYABLE_MEDIA_STATUSES = new Set([202, 404, 409, 423, 425, 429, 500, 502, 503, 504]);
const TERMINAL_SUCCESS_STATUSES = new Set(['succeeded', 'success', 'completed', 'complete', 'done', 'finished']);
const TERMINAL_FAILURE_STATUSES = new Set(['failed', 'fail', 'error', 'cancelled', 'canceled', 'expired', 'rejected', 'aborted']);

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHeaderValue(headers, name) {
    if (!headers || !name) return '';
    if (typeof headers.get === 'function') {
        return String(headers.get(name) || '');
    }
    const target = String(name).toLowerCase();
    const entry = Object.entries(headers).find(([key]) => String(key || '').toLowerCase() === target);
    return entry ? String(entry[1] || '') : '';
}

function normalizeCustomVideoBaseUrl(baseUrl = '') {
    let normalized = String(baseUrl || '').trim();
    if (!normalized) return '';

    normalized = normalized.replace(/\/+$/, '');
    normalized = normalized.replace(/\/aiproducts\/video\/seedance(?:\/tasks\/[^/]+)?$/i, '');
    normalized = normalized.replace(/\/videos?(?:\/generations)?$/i, '');
    normalized = normalized.replace(/\/models(?:\/select)?$/i, '');
    normalized = normalized.replace(/\/chat\/completions$/i, '');
    normalized = normalized.replace(/\/+$/, '');

    try {
        const parsed = new URL(normalized);
        if (parsed.hostname.toLowerCase() === 'api.cloudwise.ai' && (!parsed.pathname || parsed.pathname === '/')) {
            return `${parsed.origin}/api/v1`;
        }
    } catch {
        // Non-URL inputs keep default /v1 normalization below.
    }

    if (!/\/v\d+$/i.test(normalized)) {
        normalized = `${normalized}/v1`;
    }

    return normalized.replace(/\/+$/, '');
}

function isCloudwiseVideoEndpoint(url = '') {
    return /cloudwise\.ai|\/aiproducts\/video\//i.test(String(url || ''));
}

function isSeedanceVideoModel(modelId = '') {
    return /seedance/i.test(String(modelId || ''));
}

function isVideoGenerationEnabled(config = {}) {
    const provider = String(config?.videoProvider || '').trim().toLowerCase();
    return Boolean(provider && provider !== 'none');
}

function isVideoGenerationConfigured(config = {}) {
    if (!isVideoGenerationEnabled(config)) return false;
    const provider = String(config?.videoProvider || '').trim().toLowerCase();
    if (provider === 'custom') {
        return Boolean(String(config?.customVideoUrl || '').trim() && String(config?.customVideoKey || '').trim());
    }
    return false;
}

function isLikelyVideoModel(item) {
    if (typeof item === 'string') {
        return VIDEO_MODEL_ID_PATTERN.test(item) || item.trim().toLowerCase() === 'auto';
    }
    if (!item || typeof item !== 'object') return false;
    const id = String(item.id || item.name || item.model || item.model_id || '').trim();
    const modalities = [
        ...(Array.isArray(item.modalities) ? item.modalities : []),
        ...(Array.isArray(item.output_modalities) ? item.output_modalities : []),
        ...(Array.isArray(item.capabilities?.modalities) ? item.capabilities.modalities : []),
    ].map((value) => String(value || '').toLowerCase());
    if (modalities.some((value) => value.includes('video'))) return true;
    const type = String(item.type || item.task_type || '').toLowerCase();
    if (type.includes('video')) return true;
    return VIDEO_MODEL_ID_PATTERN.test(id) || id.toLowerCase() === 'auto';
}

function classifyCustomVideoModels(payload = {}) {
    const rawItems = Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.models)
            ? payload.models
            : Array.isArray(payload?.result)
                ? payload.result
                : Array.isArray(payload)
                    ? payload
                    : [];

    const seen = new Set();
    const seedanceModels = [];
    const videoModels = [];
    const otherModels = [];

    for (const item of rawItems) {
        const id = String(
            typeof item === 'string'
                ? item
                : (item?.id || item?.name || item?.model || item?.model_id || '')
        ).trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (isSeedanceVideoModel(id)) {
            seedanceModels.push(id);
        } else if (isLikelyVideoModel(item)) {
            videoModels.push(id);
        } else {
            otherModels.push(id);
        }
    }

    const orderedVideoModels = [...seedanceModels, ...videoModels];
    return {
        models: [...orderedVideoModels, ...otherModels],
        videoModels: orderedVideoModels,
    };
}

function extractVideoRequestFromPrompt(rawPrompt = '', fallbackModel = '') {
    let modelOverride = '';
    let normalizedPrompt = String(rawPrompt || '');

    normalizedPrompt = normalizedPrompt.replace(/\{([^{}]+)\}\s*$/i, (match, body) => {
        const modelMatch = String(body || '').match(/(?:^|[;,])\s*model\s*:\s*([^;,}]+)\s*(?:$|[;,])/i);
        if (modelMatch?.[1]) {
            modelOverride = modelMatch[1].trim();
            return '';
        }
        return match;
    });

    return {
        prompt: normalizedPrompt.trim() || String(rawPrompt || '').trim(),
        modelOverride: modelOverride || String(fallbackModel || '').trim(),
    };
}

function normalizeDuration(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return null;
        const unitMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds|秒)?$/i);
        if (unitMatch) {
            const parsedUnit = Number(unitMatch[1]);
            if (Number.isFinite(parsedUnit) && parsedUnit > 0) {
                return Math.min(60, Math.max(1, Math.round(parsedUnit)));
            }
        }
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return Math.min(60, Math.max(1, Math.round(parsed)));
}

function normalizeAspectRatio(value = '') {
    const raw = String(value || '').trim();
    if (!raw) return '';
    return /^\d+:\d+$/.test(raw) ? raw : '';
}

function extractTaskId(payload = {}) {
    const candidates = [
        payload?.task_id,
        payload?.taskId,
        payload?.id,
        payload?.data?.task_id,
        payload?.data?.taskId,
        payload?.data?.id,
        payload?.result?.task_id,
        payload?.result?.taskId,
        payload?.result?.id,
    ];
    for (const candidate of candidates) {
        const value = String(candidate || '').trim();
        if (value) return value;
    }
    return '';
}

function extractTaskStatus(payload = {}) {
    const raw = payload?.status
        ?? payload?.state
        ?? payload?.task_status
        ?? payload?.taskStatus
        ?? payload?.data?.status
        ?? payload?.data?.state
        ?? payload?.data?.task_status
        ?? payload?.result?.status
        ?? '';
    return String(raw || '').trim().toLowerCase();
}

function extractErrorMessage(payload = {}, fallback = '') {
    const candidate = payload?.error?.message
        || (typeof payload?.error === 'string' ? payload.error : '')
        || payload?.fail_reason
        || payload?.failReason
        || payload?.reason
        || payload?.message
        || payload?.data?.error?.message
        || payload?.data?.message
        || fallback;
    return String(candidate || '').trim();
}

function extractUrlFromText(text = '') {
    const raw = String(text || '').trim();
    if (!raw) return '';
    const videoTagMatch = raw.match(/<video[^>]+src=["']([^"']+)["']/i);
    if (videoTagMatch?.[1]) return videoTagMatch[1].trim();
    const mdLinkMatch = raw.match(/\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i);
    if (mdLinkMatch?.[1]) return mdLinkMatch[1].trim();
    const directUrlMatch = raw.match(/https?:\/\/[^\s"'<>()]+/i);
    return directUrlMatch ? directUrlMatch[0].replace(/[.,;!?]+$/, '') : '';
}

function extractVideoUrlFromPayload(payload = {}) {
    const contentArrayUrl = Array.isArray(payload?.content)
        ? payload.content.map((item) => item?.video_url?.url || item?.video_url || item?.url || '').find(Boolean)
        : '';
    const candidates = [
        payload?.content?.video_url,
        payload?.content?.url,
        contentArrayUrl,
        payload?.video_url,
        payload?.videoUrl,
        payload?.video?.url,
        payload?.file_url,
        payload?.download_url,
        payload?.output?.video_url,
        payload?.output?.video,
        payload?.output?.url,
        payload?.result?.video_url,
        payload?.result?.url,
        payload?.data?.content?.video_url,
        payload?.data?.video_url,
        payload?.data?.video?.url,
        payload?.data?.file_url,
        payload?.data?.download_url,
        payload?.data?.url,
        Array.isArray(payload?.data) ? payload.data[0]?.video_url : '',
        Array.isArray(payload?.data) ? payload.data[0]?.url : '',
        Array.isArray(payload?.videos) ? payload.videos[0]?.url : '',
        Array.isArray(payload?.videos) ? payload.videos[0]?.video_url : '',
        payload?.choices?.[0]?.message?.video_url,
        payload?.url,
    ];
    for (const candidate of candidates) {
        const value = String(candidate || '').trim();
        if (/^https?:\/\//i.test(value) || value.startsWith('data:video/')) {
            return value;
        }
    }
    const chatContent = payload?.choices?.[0]?.message?.content;
    if (typeof chatContent === 'string') {
        const extracted = extractUrlFromText(chatContent);
        if (extracted) return extracted;
    } else if (Array.isArray(chatContent)) {
        for (const part of chatContent) {
            const direct = part?.video_url?.url || part?.video_url || part?.url;
            if (typeof direct === 'string' && (/^https?:\/\//i.test(direct.trim()) || direct.trim().startsWith('data:video/'))) {
                return direct.trim();
            }
            if (typeof part?.text === 'string') {
                const extracted = extractUrlFromText(part.text);
                if (extracted) return extracted;
            }
        }
    }
    return '';
}

function extractBase64VideoFromPayload(payload = {}) {
    const candidates = [
        payload?.b64_json,
        payload?.video_base64,
        payload?.data?.[0]?.b64_json,
        payload?.videos?.[0]?.b64_json,
    ];
    for (const candidate of candidates) {
        const clean = String(candidate || '').replace(/[\s\r\n]/g, '').trim();
        if (clean) return clean;
    }
    return '';
}

function detectVideoMimeFromBuffer(buffer = Buffer.alloc(0)) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
    if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
        const brand = buffer.subarray(8, 12).toString('ascii').toLowerCase();
        return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
    }
    if (buffer[0] === 0x1A && buffer[1] === 0x45 && buffer[2] === 0xDF && buffer[3] === 0xA3) {
        return 'video/webm';
    }
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'AVI ') {
        return 'video/x-msvideo';
    }
    return '';
}

function videoExtensionForMime(mime = '', url = '') {
    const normalized = String(mime || '').trim().toLowerCase();
    if (normalized === 'video/webm') return 'webm';
    if (normalized === 'video/quicktime') return 'mov';
    if (normalized === 'video/x-msvideo') return 'avi';
    if (normalized === 'video/mp4') return 'mp4';
    const urlPath = String(url || '').split('?')[0].toLowerCase();
    if (urlPath.endsWith('.webm')) return 'webm';
    if (urlPath.endsWith('.mov')) return 'mov';
    if (urlPath.endsWith('.avi')) return 'avi';
    return 'mp4';
}

function resolveVideoProtocol({ rawUrl = '', baseUrl = '', modelId = '', protocol = 'auto' } = {}) {
    const normalizedProtocol = String(protocol || 'auto').trim().toLowerCase();
    if (['cloudwise-seedance', 'openai-videos', 'chat-completions'].includes(normalizedProtocol)) {
        return normalizedProtocol;
    }
    if (/\/aiproducts\/video\/seedance/i.test(rawUrl) || isSeedanceVideoModel(modelId)) {
        return 'cloudwise-seedance';
    }
    if (isCloudwiseVideoEndpoint(rawUrl || baseUrl) && !modelId) {
        return 'cloudwise-seedance';
    }
    return 'openai-videos';
}

async function resolveSmartRouterVideoModel({
    baseUrl,
    apiKey,
    routerKey,
    prompt,
    httpClient = axios,
}) {
    const key = String(routerKey || apiKey || '').trim();
    if (!key) {
        throw new Error('Smart Router API key is required when model is "auto".');
    }
    const response = await httpClient.post(`${baseUrl}/models/select`, {
        model: 'auto',
        task_type: 'video_generation',
        prompt,
    }, {
        headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
        },
        timeout: 20000,
    });
    const selected = String(
        response?.data?.model_id
        || response?.data?.model
        || response?.data?.data?.model_id
        || ''
    ).trim();
    if (!selected) {
        throw new Error('Smart Router did not return a video model_id.');
    }
    return selected;
}

async function pollVideoTask({
    pollUrls,
    headers,
    httpClient = axios,
    pollIntervalMs = 3000,
    pollTimeoutMs = 600000,
}) {
    const deadline = Date.now() + Math.max(1000, Number(pollTimeoutMs) || 600000);
    const interval = Math.max(10, Number(pollIntervalMs) || 3000);
    let activePollIndex = 0;

    while (Date.now() < deadline) {
        const pollUrl = pollUrls[activePollIndex];
        const response = await httpClient.get(pollUrl, {
            headers,
            timeout: 30000,
            validateStatus: () => true,
        });

        if (isEndpointMissingStatus(response.status, response.data) && activePollIndex < pollUrls.length - 1) {
            activePollIndex += 1;
            continue;
        }
        if (response.status < 200 || response.status >= 300) {
            const msg = extractErrorMessage(response.data, `Video status check failed with HTTP ${response.status}.`);
            throw new Error(msg);
        }

        const payload = response.data || {};
        const status = extractTaskStatus(payload);
        const videoUrl = extractVideoUrlFromPayload(payload);
        const base64Video = extractBase64VideoFromPayload(payload);

        if (TERMINAL_FAILURE_STATUSES.has(status)) {
            throw new Error(extractErrorMessage(payload, `Video generation task ${status || 'failed'}.`));
        }
        if (TERMINAL_SUCCESS_STATUSES.has(status) || videoUrl || base64Video) {
            if (!videoUrl && !base64Video) {
                throw new Error('Video generation completed without returning a video URL or payload.');
            }
            return { videoUrl, base64Video, payload };
        }

        await sleep(interval);
    }

    throw new Error('Video generation timed out while waiting for completion.');
}

async function downloadVideoBuffer(videoUrl, { httpClient = axios, attempts = 4, retryDelayMs = 1200, timeout = 120000 } = {}) {
    const targetUrl = String(videoUrl || '').trim();
    if (!targetUrl) throw new Error('Video URL is empty.');

    if (targetUrl.startsWith('data:video/')) {
        const match = targetUrl.match(/^data:(video\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
        if (!match) throw new Error('Video data URI is invalid.');
        const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
        return { buffer, mime: match[1].toLowerCase() };
    }

    let lastError = null;
    for (let attempt = 0; attempt < Math.max(1, Number(attempts) || 4); attempt += 1) {
        try {
            const response = await httpClient.get(targetUrl, {
                responseType: 'arraybuffer',
                timeout,
                validateStatus: () => true,
                headers: { Accept: 'video/*,*/*;q=0.8' },
            });
            if (response.status < 200 || response.status >= 300) {
                const err = new Error(`Video download failed with HTTP ${response.status}.`);
                err.status = response.status;
                throw err;
            }
            const buffer = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data || []);
            const declaredMime = getHeaderValue(response.headers, 'content-type').split(';')[0].trim().toLowerCase();
            if (declaredMime.includes('text/html') || declaredMime.includes('application/json')) {
                throw new Error(`Video download returned ${declaredMime} instead of a video file.`);
            }
            const detectedMime = detectVideoMimeFromBuffer(buffer);
            if (!detectedMime && !declaredMime.startsWith('video/') && buffer.length < 256) {
                throw new Error(`Downloaded video payload is too small (${buffer.length} bytes).`);
            }
            return {
                buffer,
                mime: detectedMime || (declaredMime.startsWith('video/') ? declaredMime : 'video/mp4'),
            };
        } catch (error) {
            lastError = error;
            const status = Number(error?.status) || Number(error?.response?.status) || 0;
            if (attempt >= attempts - 1 || (!RETRYABLE_MEDIA_STATUSES.has(status) && status !== 0)) {
                break;
            }
            await sleep(retryDelayMs * (attempt + 1));
        }
    }
    throw lastError || new Error('Failed to download generated video.');
}

function sanitizeArtifactName(name = '', fallback = 'generated-video') {
    const normalized = String(name || fallback).trim();
    return normalized.replace(/[<>:"/\\|?*\x00-\x1F]+/g, '_').slice(0, 80) || fallback;
}

async function persistGeneratedVideo({
    videoUrl = '',
    base64Video = '',
    prompt = '',
    chatId = '',
    assistantMsgId = '',
    reportsDir,
    buildDownloadableFile,
    httpClient = axios,
}) {
    if (!reportsDir || typeof buildDownloadableFile !== 'function') {
        return null;
    }

    let buffer;
    let mime = 'video/mp4';
    if (base64Video) {
        buffer = Buffer.from(base64Video, 'base64');
        mime = detectVideoMimeFromBuffer(buffer) || 'video/mp4';
    } else {
        const downloaded = await downloadVideoBuffer(videoUrl, { httpClient });
        buffer = downloaded.buffer;
        mime = downloaded.mime;
    }

    if (!buffer?.length) return null;

    const ext = videoExtensionForMime(mime, videoUrl);
    const safePromptName = sanitizeArtifactName(String(prompt || '').slice(0, 60), 'generated-video');
    const hashSuffix = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 8);
    const outputDir = path.join(reportsDir, `video_${chatId || 'local'}_${assistantMsgId || Date.now()}`);
    const filePath = path.join(outputDir, `${safePromptName}-${hashSuffix}.${ext}`);

    await fs.ensureDir(outputDir);
    await fs.writeFile(filePath, buffer);
    const downloadable = await buildDownloadableFile(filePath);
    if (!downloadable) return null;

    return {
        ...downloadable,
        kind: 'generated-video',
        mimeType: mime,
    };
}

async function generateViaChatCompletions({ baseUrl, headers, modelId, prompt, referenceImageUrl = '', httpClient = axios, pollIntervalMs = 3000, pollTimeoutMs = 600000 }) {
    const content = [
        { type: 'text', text: prompt },
        ...(referenceImageUrl ? [{ type: 'image_url', image_url: { url: referenceImageUrl } }] : []),
    ];
    let chatRes;
    try {
        chatRes = await httpClient.post(`${baseUrl}/chat/completions`, {
            model: modelId,
            messages: [{ role: 'user', content }],
        }, { headers, timeout: 300000 });
    } catch (error) {
        const status = Number(error?.response?.status) || 0;
        const message = extractErrorMessage(error?.response?.data, error?.message || '').toLowerCase();
        if (!referenceImageUrl && (status === 400 || status === 422) && /string|must be a string/i.test(message)) {
            chatRes = await httpClient.post(`${baseUrl}/chat/completions`, {
                model: modelId,
                messages: [{ role: 'user', content: prompt }],
            }, { headers, timeout: 300000 });
        } else {
            throw error;
        }
    }

    const chatData = chatRes?.data || {};
    const videoUrl = extractVideoUrlFromPayload(chatData);
    const base64Video = extractBase64VideoFromPayload(chatData);
    if (videoUrl || base64Video) {
        return { videoUrl, base64Video, payload: chatData };
    }

    let taskId = '';
    const topLevelId = String(chatData?.task_id || chatData?.taskId || chatData?.data?.task_id || chatData?.data?.taskId || '').trim();
    if (topLevelId) {
        taskId = topLevelId;
    } else if (typeof chatData?.choices?.[0]?.message?.content === 'string') {
        try {
            const parsedContent = JSON.parse(chatData.choices[0].message.content);
            taskId = extractTaskId(parsedContent);
        } catch {
            // Not JSON content.
        }
    }
    if (taskId) {
        const encodedId = encodeURIComponent(taskId);
        return pollVideoTask({
            pollUrls: [
                `${baseUrl}/videos/${encodedId}`,
                `${baseUrl}/videos/tasks/${encodedId}`,
                `${baseUrl}/tasks/${encodedId}`,
            ],
            headers,
            httpClient,
            pollIntervalMs,
            pollTimeoutMs,
        });
    }

    throw new Error('Chat completions endpoint did not return a video URL.');
}

function isEndpointMissingStatus(status, data, fallbackMessage = '') {
    const code = Number(status) || 0;
    if (code === 404 || code === 405) return true;
    const message = extractErrorMessage(data, fallbackMessage).toLowerCase();
    return /\bapi not found\b|route not found|endpoint not found|no such api/i.test(message);
}

function isEndpointMissingError(error) {
    return isEndpointMissingStatus(error?.response?.status, error?.response?.data, error?.message || '');
}

function toContentArrayBody(body = {}) {
    const content = [{ type: 'text', text: String(body.prompt || '').trim() }];
    if (body.image_url) {
        content.push({ type: 'image_url', image_url: { url: body.image_url } });
    }
    const next = { ...body, content };
    delete next.prompt;
    delete next.image_url;
    return next;
}

const DEFAULT_VIDEO_RESOLUTIONS = ['1080p', '720p', '480p'];

function normalizeVideoResolution(value = '') {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const shorthand = raw.match(/^(\d{3,4})\s*p$/i);
    if (shorthand) return `${shorthand[1]}p`;
    const dimensions = raw.match(/^(\d{3,5})\s*[x×*]\s*(\d{3,5})$/i);
    if (dimensions) return `${dimensions[1]}x${dimensions[2]}`;
    return raw;
}

function parseAllowedResolutionsFromError(message = '') {
    const tokens = String(message || '').match(/\b\d{3,4}\s*p\b/gi) || [];
    const seen = new Set();
    const result = [];
    for (const token of tokens) {
        const normalized = normalizeVideoResolution(token);
        if (!normalized || seen.has(normalized.toLowerCase())) continue;
        seen.add(normalized.toLowerCase());
        result.push(normalized);
    }
    return result;
}

function pickNextVideoResolution(currentResolution, allowedResolutions = []) {
    const pool = allowedResolutions.length > 0 ? allowedResolutions : DEFAULT_VIDEO_RESOLUTIONS;
    const current = normalizeVideoResolution(currentResolution).toLowerCase();
    const next = pool.find((candidate) => normalizeVideoResolution(candidate).toLowerCase() !== current);
    return next ? normalizeVideoResolution(next) : '';
}

function parseAllowedDurationsFromError(message = '', currentDuration = null) {
    const matches = String(message || '').match(/\b([1-9]\d?)\b/g) || [];
    const seen = new Set();
    const result = [];
    for (const token of matches) {
        const num = Number(token);
        if (Number.isInteger(num) && num >= 1 && num <= 60 && num !== currentDuration && !seen.has(num)) {
            seen.add(num);
            result.push(num);
        }
    }
    return result;
}

async function submitVideoWithOptionalFallback({ endpoint, body, headers, httpClient = axios, logLabel = 'Video' }) {
    let currentBody = { ...body };
    let convertedToContentArray = false;
    let swappedAspectToRatio = false;
    let strippedAspectParams = false;
    let strippedResolution = false;
    let adjustedDurationCount = 0;
    let resolutionAttemptCount = 0;

    for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
            return await httpClient.post(endpoint, currentBody, { headers, timeout: 120000 });
        } catch (error) {
            const status = Number(error?.response?.status) || 0;
            const rawMessage = extractErrorMessage(error?.response?.data, error.message);
            const message = rawMessage.toLowerCase();
            console.warn(`[${logLabel}] Submit attempt ${attempt + 1} failed (${status || 'error'}) at ${endpoint}: ${rawMessage}`);
            console.warn(`[${logLabel}] Request body: ${JSON.stringify(currentBody).slice(0, 2000)}`);
            console.warn(`[${logLabel}] Raw response body: ${JSON.stringify(error?.response?.data ?? null).slice(0, 2000)}`);

            if (!convertedToContentArray && !Array.isArray(currentBody.content)
                && [400, 422, 500].includes(status)
                && /\bcontent\b/.test(message) && /(array|non-empty|required|missing)/i.test(message)) {
                convertedToContentArray = true;
                currentBody = toContentArrayBody(currentBody);
                continue;
            }

            if (status !== 400 && status !== 422) {
                throw error;
            }

            if (/\bduration\b/.test(message)) {
                const mentionsPositiveRequired = /(positive\s+integer|required|missing|must\s+be)/i.test(message);
                const mentionsUnknownField = /(unknown|unexpected|unrecognized|not allowed|additional properties)/i.test(message);

                if (adjustedDurationCount < 2) {
                    const currentDur = Number.isInteger(currentBody.duration) ? currentBody.duration : null;
                    if (currentDur === null && mentionsPositiveRequired) {
                        adjustedDurationCount += 1;
                        currentBody = { ...currentBody, duration: 5 };
                        continue;
                    }
                    const suggested = parseAllowedDurationsFromError(rawMessage, currentDur);
                    if (suggested.length > 0) {
                        adjustedDurationCount += 1;
                        currentBody = { ...currentBody, duration: suggested[0] };
                        continue;
                    }
                }
                if (Object.hasOwn(currentBody, 'duration') && (mentionsUnknownField || !mentionsPositiveRequired)) {
                    const nextBody = { ...currentBody };
                    delete nextBody.duration;
                    currentBody = nextBody;
                    continue;
                }
            }

            if (/\bresolution\b/.test(message) && resolutionAttemptCount < 3) {
                const allowedResolutions = parseAllowedResolutionsFromError(rawMessage);
                const nextResolution = pickNextVideoResolution(currentBody.resolution, allowedResolutions);
                if (nextResolution) {
                    resolutionAttemptCount += 1;
                    currentBody = { ...currentBody, resolution: nextResolution };
                    continue;
                }
            }

            if (Object.hasOwn(currentBody, 'aspect_ratio') && !swappedAspectToRatio
                && /(aspect_ratio|ratio|unknown|unsupported|invalid)/i.test(message)) {
                swappedAspectToRatio = true;
                const nextBody = { ...currentBody, ratio: currentBody.aspect_ratio };
                delete nextBody.aspect_ratio;
                currentBody = nextBody;
                continue;
            }

            if ((Object.hasOwn(currentBody, 'aspect_ratio') || Object.hasOwn(currentBody, 'ratio'))
                && !strippedAspectParams
                && /(aspect_ratio|ratio|unknown|unsupported|invalid)/i.test(message)) {
                strippedAspectParams = true;
                const nextBody = { ...currentBody };
                delete nextBody.aspect_ratio;
                delete nextBody.ratio;
                currentBody = nextBody;
                continue;
            }

            if (Object.hasOwn(currentBody, 'resolution') && !strippedResolution
                && /(resolution|unknown|unsupported|invalid)/i.test(message)) {
                strippedResolution = true;
                const nextBody = { ...currentBody };
                delete nextBody.resolution;
                currentBody = nextBody;
                continue;
            }

            if (/(unknown|unsupported|invalid)/i.test(message)) {
                if (!strippedAspectParams && (Object.hasOwn(currentBody, 'aspect_ratio') || Object.hasOwn(currentBody, 'ratio'))) {
                    strippedAspectParams = true;
                    const nextBody = { ...currentBody };
                    delete nextBody.aspect_ratio;
                    delete nextBody.ratio;
                    currentBody = nextBody;
                    continue;
                }
                if (!strippedResolution && Object.hasOwn(currentBody, 'resolution')) {
                    strippedResolution = true;
                    const nextBody = { ...currentBody };
                    delete nextBody.resolution;
                    currentBody = nextBody;
                    continue;
                }
            }

            throw error;
        }
    }
    throw new Error('Video submission failed after payload compatibility retries.');
}

async function generateVideoWithConfiguredProvider({
    prompt = '',
    config = {},
    referenceImages = [],
    chatId = '',
    assistantMsgId = '',
    requestedDuration,
    requestedAspectRatio = '',
    requestedResolution = '',
    reportsDir = '',
    buildDownloadableFile = null,
    httpClient = axios,
    pollIntervalMs = 3000,
    pollTimeoutMs = 600000,
    logLabel = 'Video',
} = {}) {
    const provider = String(config?.videoProvider || '').trim().toLowerCase();
    const request = extractVideoRequestFromPrompt(prompt, config?.customVideoModel || '');
    const normalizedPrompt = request.prompt;

    if (!normalizedPrompt) {
        return { observation: 'Error: Video prompt is empty.', generatedFile: null, error: 'Video prompt is empty.' };
    }
    if (!provider || provider === 'none') {
        return { observation: 'Error: Video generation is disabled in Settings.', generatedFile: null, error: 'Video generation is disabled.' };
    }
    if (provider !== 'custom') {
        return { observation: `Error: Unsupported video provider "${provider}".`, generatedFile: null, error: `Unsupported video provider "${provider}".` };
    }

    const rawUrl = String(config?.customVideoUrl || '').trim();
    const baseUrl = normalizeCustomVideoBaseUrl(rawUrl);
    const apiKey = String(config?.customVideoKey || '').trim();
    if (!baseUrl) {
        return { observation: 'Error: Custom Video API Base URL is not configured.', generatedFile: null, error: 'Custom Video API Base URL is not configured.' };
    }
    if (!apiKey) {
        return { observation: 'Error: Custom Video API Key is not configured.', generatedFile: null, error: 'Custom Video API Key is not configured.' };
    }

    const headers = {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
    };

    try {
        let modelId = request.modelOverride || String(config?.customVideoModel || '').trim();
        if (modelId.toLowerCase() === 'auto') {
            modelId = await resolveSmartRouterVideoModel({
                baseUrl,
                apiKey,
                routerKey: config?.customVideoRouterKey || '',
                prompt: normalizedPrompt,
                httpClient,
            });
            console.log(`[${logLabel}] Smart Router selected video model: ${modelId}`);
        }
        if (!modelId) {
            modelId = isCloudwiseVideoEndpoint(rawUrl || baseUrl) ? 'dreamina-seedance-2-5-260628' : 'sora-2';
        }

        const protocol = resolveVideoProtocol({
            rawUrl,
            baseUrl,
            modelId,
            protocol: config?.customVideoProtocol || 'auto',
        });

        const duration = normalizeDuration(requestedDuration) ?? normalizeDuration(config?.customVideoDuration);
        const aspectRatio = normalizeAspectRatio(requestedAspectRatio || config?.customVideoAspectRatio);
        const resolution = String(requestedResolution || config?.customVideoResolution || '').trim();
        const latestImage = Array.isArray(referenceImages) && referenceImages.length > 0
            ? referenceImages[referenceImages.length - 1]
            : null;
        const referenceImageUrl = latestImage?.b64
            ? `data:${latestImage.mimeType || 'image/jpeg'};base64,${latestImage.b64}`
            : '';

        console.log(`[${logLabel}] Calling Video Model: ${modelId} (${protocol})`);

        let videoResult = null;
        let taskId = '';

        if (protocol === 'cloudwise-seedance') {
            const body = { model: modelId, prompt: normalizedPrompt };
            if (duration) body.duration = duration;
            if (aspectRatio) body.aspect_ratio = aspectRatio;
            if (resolution) body.resolution = resolution;
            if (referenceImageUrl) body.image_url = referenceImageUrl;

            const submitRes = await submitVideoWithOptionalFallback({
                endpoint: `${baseUrl}/aiproducts/video/seedance`,
                body,
                headers,
                httpClient,
                logLabel: 'CustomVideo:seedance',
            });
            const submitData = submitRes?.data || {};
            const immediateUrl = extractVideoUrlFromPayload(submitData);
            const immediateB64 = extractBase64VideoFromPayload(submitData);
            if (immediateUrl || immediateB64) {
                videoResult = { videoUrl: immediateUrl, base64Video: immediateB64, payload: submitData };
            } else {
                taskId = extractTaskId(submitData);
                if (!taskId) {
                    throw new Error(extractErrorMessage(submitData, 'Seedance API did not return a task_id or video URL.'));
                }
                videoResult = await pollVideoTask({
                    pollUrls: [`${baseUrl}/aiproducts/video/seedance/tasks/${encodeURIComponent(taskId)}`],
                    headers,
                    httpClient,
                    pollIntervalMs,
                    pollTimeoutMs,
                });
            }
        } else if (protocol === 'chat-completions') {
            videoResult = await generateViaChatCompletions({
                baseUrl,
                headers,
                modelId,
                prompt: normalizedPrompt,
                referenceImageUrl,
                httpClient,
                pollIntervalMs,
                pollTimeoutMs,
            });
        } else {
            const body = { model: modelId, prompt: normalizedPrompt };
            if (duration) body.duration = duration;
            if (aspectRatio) body.aspect_ratio = aspectRatio;
            if (resolution) body.resolution = resolution;
            if (referenceImageUrl) body.image_url = referenceImageUrl;

            const submitCandidates = [
                `${baseUrl}/videos/generations`,
                `${baseUrl}/videos`,
                `${baseUrl}/video/generations`,
            ];
            let submitRes = null;
            let usedEndpoint = '';
            let lastEndpointError = null;
            for (const endpoint of submitCandidates) {
                try {
                    submitRes = await submitVideoWithOptionalFallback({
                        endpoint,
                        body,
                        headers,
                        httpClient,
                        logLabel: 'CustomVideo:openai',
                    });
                    usedEndpoint = endpoint;
                    break;
                } catch (err) {
                    if (isEndpointMissingError(err)) {
                        lastEndpointError = err;
                        continue;
                    }
                    throw err;
                }
            }

            if (!submitRes && String(config?.customVideoProtocol || 'auto').toLowerCase() === 'auto') {
                try {
                    videoResult = await generateViaChatCompletions({
                        baseUrl,
                        headers,
                        modelId,
                        prompt: normalizedPrompt,
                        referenceImageUrl,
                        httpClient,
                        pollIntervalMs,
                        pollTimeoutMs,
                    });
                } catch (chatErr) {
                    if (isCloudwiseVideoEndpoint(rawUrl || baseUrl) && !isSeedanceVideoModel(modelId)
                        && (isEndpointMissingError(chatErr) || isEndpointMissingError(lastEndpointError))) {
                        throw new Error(
                            `API not found (模型 "${modelId}" 在当前网关下没有可用的视频生成端点；如使用 Seedance 系列模型，请改选 Seedance 模型或切换对应协议)`
                        );
                    }
                    throw chatErr;
                }
            } else if (!submitRes) {
                throw lastEndpointError || new Error('Video generation endpoint returned 404.');
            } else {
                const submitData = submitRes?.data || {};
                const immediateUrl = extractVideoUrlFromPayload(submitData);
                const immediateB64 = extractBase64VideoFromPayload(submitData);
                if (immediateUrl || immediateB64) {
                    videoResult = { videoUrl: immediateUrl, base64Video: immediateB64, payload: submitData };
                } else {
                    taskId = extractTaskId(submitData);
                    if (!taskId) {
                        throw new Error(extractErrorMessage(submitData, 'Video API did not return a task ID or video URL.'));
                    }
                    const encodedId = encodeURIComponent(taskId);
                    const pollUrls = [...new Set([
                        `${usedEndpoint}/${encodedId}`,
                        `${usedEndpoint}/tasks/${encodedId}`,
                        `${baseUrl}/videos/tasks/${encodedId}`,
                        `${baseUrl}/videos/${encodedId}`,
                        `${baseUrl}/tasks/${encodedId}`,
                    ])];
                    videoResult = await pollVideoTask({
                        pollUrls,
                        headers,
                        httpClient,
                        pollIntervalMs,
                        pollTimeoutMs,
                    });
                }
            }
        }

        let generatedFile = null;
        try {
            generatedFile = await persistGeneratedVideo({
                videoUrl: videoResult.videoUrl,
                base64Video: videoResult.base64Video,
                prompt: normalizedPrompt,
                chatId,
                assistantMsgId,
                reportsDir,
                buildDownloadableFile,
                httpClient,
            });
        } catch (persistError) {
            console.warn(`[${logLabel}] Failed to persist generated video artifact:`, persistError?.message || persistError);
        }

        if (generatedFile) {
            generatedFile = {
                ...generatedFile,
                prompt: normalizedPrompt,
                model: modelId,
                ...(taskId ? { taskId } : {}),
            };
        }

        const displayUrl = generatedFile?.downloadUrl || videoResult.videoUrl;
        if (!displayUrl) {
            throw new Error('Video generation finished but no playable video file could be saved.');
        }

        return {
            observation: `Video generated (${modelId}): ${displayUrl}`,
            videoUrl: displayUrl,
            remoteVideoUrl: videoResult.videoUrl || '',
            model: modelId,
            taskId,
            generatedFile,
        };
    } catch (error) {
        const message = extractErrorMessage(error?.response?.data, error?.message || 'Unknown error');
        const status = Number(error?.response?.status) || 0;
        console.warn(`[${logLabel}] Video generation failed (${status || 'error'}): ${message}`);
        console.warn(`[${logLabel}] Raw response body: ${JSON.stringify(error?.response?.data ?? null).slice(0, 2000)}`);
        return {
            observation: `Error calling Custom Video API: ${message}`,
            generatedFile: null,
            error: message,
        };
    }
}

module.exports = {
    classifyCustomVideoModels,
    detectVideoMimeFromBuffer,
    extractVideoRequestFromPrompt,
    extractVideoUrlFromPayload,
    generateVideoWithConfiguredProvider,
    isCloudwiseVideoEndpoint,
    isSeedanceVideoModel,
    isVideoGenerationConfigured,
    isVideoGenerationEnabled,
    normalizeCustomVideoBaseUrl,
    resolveVideoProtocol,
    videoExtensionForMime,
};
