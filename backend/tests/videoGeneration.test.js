'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
    classifyCustomVideoModels,
    extractVideoUrlFromPayload,
    generateVideoWithConfiguredProvider,
    normalizeCustomVideoBaseUrl,
} = require('../services/videoGeneration');
const { createToolRegistry } = require('../services/agentTools');
const { buildCapabilityProfile } = require('../services/capabilityProfile');

const SAMPLE_MP4 = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom', 'ascii'),
    Buffer.alloc(32, 0x01),
]);

test('normalizeCustomVideoBaseUrl adapts Cloudwise MaaS and OpenAI-style URLs', () => {
    assert.equal(normalizeCustomVideoBaseUrl('https://api.cloudwise.ai'), 'https://api.cloudwise.ai/api/v1');
    assert.equal(normalizeCustomVideoBaseUrl('https://api.cloudwise.ai/api/v1/'), 'https://api.cloudwise.ai/api/v1');
    assert.equal(
        normalizeCustomVideoBaseUrl('https://api.cloudwise.ai/api/v1/aiproducts/video/seedance'),
        'https://api.cloudwise.ai/api/v1'
    );
    assert.equal(normalizeCustomVideoBaseUrl('https://api.openai.com/v1/videos/generations'), 'https://api.openai.com/v1');
    assert.equal(normalizeCustomVideoBaseUrl('https://custom.example.com'), 'https://custom.example.com/v1');
});

test('extractVideoUrlFromPayload extracts structured chat completions video URLs', () => {
    assert.equal(
        extractVideoUrlFromPayload({
            choices: [{
                message: {
                    content: [
                        { type: 'text', text: 'Done' },
                        { type: 'video_url', video_url: { url: 'https://cdn.test/minimax-h3.mp4' } },
                    ],
                },
            }],
        }),
        'https://cdn.test/minimax-h3.mp4'
    );
});

test('classifyCustomVideoModels prioritizes Cloudwise and general video models ahead of text models', () => {
    const classified = classifyCustomVideoModels({
        data: [
            { id: 'gpt-5.4' },
            { id: 'dreamina-seedance-2-5-260628' },
            { id: 'MiniMax-H3' },
            { id: 'claude-sonnet-5-5' },
            { id: 'wan3.0-video' },
            { id: 'auto' },
        ],
    });
    assert.deepEqual(classified.videoModels, [
        'dreamina-seedance-2-5-260628',
        'MiniMax-H3',
        'wan3.0-video',
        'auto',
    ]);
    assert.deepEqual(classified.models, [
        'dreamina-seedance-2-5-260628',
        'MiniMax-H3',
        'wan3.0-video',
        'auto',
        'gpt-5.4',
        'claude-sonnet-5-5',
    ]);
});

test('Cloudwise non-Seedance models fall back across endpoints and explain API not found clearly', async () => {
    const postUrls = [];
    const httpClient = {
        async post(url) {
            postUrls.push(url);
            const err = new Error('API not found');
            err.response = { status: 400, data: { error: { message: 'API not found' } } };
            throw err;
        },
    };

    const result = await generateVideoWithConfiguredProvider({
        prompt: 'Anime short test',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.cloudwise.ai/api/v1',
            customVideoKey: 'ak_main_test',
            customVideoModel: 'wan3.0-video',
        },
        httpClient,
    });

    assert.deepEqual(postUrls, [
        'https://api.cloudwise.ai/api/v1/videos/generations',
        'https://api.cloudwise.ai/api/v1/videos',
        'https://api.cloudwise.ai/api/v1/video/generations',
        'https://api.cloudwise.ai/api/v1/chat/completions',
    ]);
    assert.match(result.error, /Seedance/);
});

test('MiniMax-H3 chat completions uses array content format and persists returned video', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saki-video-minimax-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const chatBodies = [];
    const httpClient = {
        async post(url, body) {
            if (!url.endsWith('/chat/completions')) {
                const err = new Error('API not found');
                err.response = { status: 404, data: { message: 'API not found' } };
                throw err;
            }
            chatBodies.push(body);
            return {
                data: {
                    choices: [{
                        message: {
                            content: 'Here is your video: https://cdn.cloudwise.test/minimax-h3.mp4',
                        },
                    }],
                },
            };
        },
        async get() {
            return { status: 200, headers: { 'content-type': 'video/mp4' }, data: SAMPLE_MP4 };
        },
    };

    const result = await generateVideoWithConfiguredProvider({
        prompt: 'Anime school girl dancing',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.cloudwise.ai/api/v1',
            customVideoKey: 'ak_main_test',
            customVideoModel: 'MiniMax-H3',
        },
        reportsDir: tmpDir,
        buildDownloadableFile: async (filePath) => ({ name: path.basename(filePath), filePath, downloadUrl: '/api/files/download?path=h3' }),
        httpClient,
    });

    assert.equal(chatBodies.length, 1);
    assert.ok(Array.isArray(chatBodies[0].messages[0].content));
    assert.deepEqual(chatBodies[0].messages[0].content, [{ type: 'text', text: 'Anime school girl dancing' }]);
    assert.equal(result.generatedFile.kind, 'generated-video');
    assert.equal(result.error, undefined);
});

test('video submission retries with top-level content array when endpoint requires it for MiniMax-H3', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saki-video-content-arr-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const submittedBodies = [];
    const pollUrls = [];
    const httpClient = {
        async post(url, body) {
            submittedBodies.push({ url, body });
            if (!Array.isArray(body.content)) {
                const err = new Error('content must be a non-empty array for MiniMax-H3');
                err.response = { status: 400, data: { error: { message: 'content must be a non-empty array for MiniMax-H3' } } };
                throw err;
            }
            if (body.aspect_ratio) {
                const err = new Error('unsupported parameter aspect_ratio');
                err.response = { status: 400, data: { error: { message: 'unsupported parameter aspect_ratio' } } };
                throw err;
            }
            return { data: { task_id: 'mm-task-99' } };
        },
        async get(url) {
            pollUrls.push(url);
            if (url.endsWith('/videos/generations/mm-task-99')) {
                return { status: 400, data: { error: { message: 'API not found' } } };
            }
            if (url.endsWith('/videos/generations/tasks/mm-task-99')) {
                return { status: 200, data: { status: 'succeeded', content: { video_url: 'https://cdn.cloudwise.test/mm99.mp4' } } };
            }
            return { status: 200, headers: { 'content-type': 'video/mp4' }, data: SAMPLE_MP4 };
        },
    };

    const result = await generateVideoWithConfiguredProvider({
        prompt: 'Anime school girl dancing',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.cloudwise.ai/api/v1',
            customVideoKey: 'ak_main_test',
            customVideoModel: 'MiniMax-H3',
            customVideoDuration: 5,
            customVideoAspectRatio: '16:9',
        },
        reportsDir: tmpDir,
        buildDownloadableFile: async (filePath) => ({ name: path.basename(filePath), filePath, downloadUrl: '/api/files/download?path=mm99' }),
        httpClient,
        pollIntervalMs: 10,
        pollTimeoutMs: 2000,
    });

    assert.equal(submittedBodies.length, 3);
    assert.equal(submittedBodies[0].body.prompt, 'Anime school girl dancing');
    assert.deepEqual(submittedBodies[1].body.content, [{ type: 'text', text: 'Anime school girl dancing' }]);
    assert.deepEqual(submittedBodies[2].body, {
        model: 'MiniMax-H3',
        duration: 5,
        ratio: '16:9',
        content: [{ type: 'text', text: 'Anime school girl dancing' }],
    });
    assert.deepEqual(pollUrls.slice(0, 2), [
        'https://api.cloudwise.ai/api/v1/videos/generations/mm-task-99',
        'https://api.cloudwise.ai/api/v1/videos/generations/tasks/mm-task-99',
    ]);
    assert.equal(result.taskId, 'mm-task-99');
    assert.equal(result.generatedFile.kind, 'generated-video');
    assert.equal(result.error, undefined);
});

test('video submission retries with top-level content array and preserves duration for MiniMax-H3', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saki-video-minimax-h3-test-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const submittedBodies = [];
    const pollUrls = [];

    const httpClient = {
        async post(url, body) {
            submittedBodies.push({ url, body: structuredClone(body) });
            if (submittedBodies.length === 1) {
                throw {
                    response: {
                        status: 400,
                        data: { error: { message: 'content must be a non-empty array for MiniMax-H3' } },
                    },
                };
            }
            if (submittedBodies.length === 2) {
                throw {
                    response: {
                        status: 400,
                        data: { error: { message: 'unknown field: aspect_ratio' } },
                    },
                };
            }
            if (submittedBodies.length === 3) {
                throw {
                    response: {
                        status: 400,
                        data: { error: { message: 'invalid field: ratio' } },
                    },
                };
            }
            assert.ok(Number.isInteger(body.duration) && body.duration > 0, 'duration must remain a positive integer');
            return {
                status: 200,
                data: { id: 'task-minimax-h3-1' },
            };
        },
        async get(url) {
            pollUrls.push(url);
            if (url === 'https://api.example.com/v1/videos/generations/task-minimax-h3-1') {
                return { status: 400, data: { message: 'API not found' } };
            }
            if (url === 'https://api.example.com/v1/videos/generations/tasks/task-minimax-h3-1') {
                return {
                    status: 200,
                    data: {
                        status: 'succeeded',
                        content: [{ type: 'video_url', video_url: { url: 'https://cdn.example.com/minimax-h3.mp4' } }],
                    },
                };
            }
            if (url === 'https://cdn.example.com/minimax-h3.mp4') {
                return { status: 200, headers: { 'content-type': 'video/mp4' }, data: SAMPLE_MP4 };
            }
            throw new Error(`Unexpected GET ${url}`);
        },
    };

    const result = await generateVideoWithConfiguredProvider({
        prompt: 'Anime schoolgirl dancing energetically',
        requestedDuration: 5,
        requestedAspectRatio: '16:9',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.example.com/v1',
            customVideoKey: 'test-key',
            customVideoModel: 'MiniMax-H3',
            customVideoProtocol: 'openai-videos',
        },
        httpClient,
        reportsDir: tmpDir,
        pollIntervalMs: 1,
        pollTimeoutMs: 2000,
        buildDownloadableFile: async (filePath) => ({
            name: path.basename(filePath),
            filePath,
            downloadUrl: `/api/download/${path.basename(filePath)}`,
        }),
    });

    assert.equal(result.error, undefined);
    assert.equal(submittedBodies.length, 4);
    assert.ok(Array.isArray(submittedBodies[1].body.content));
    assert.equal(submittedBodies[1].body.prompt, undefined);
    assert.equal(submittedBodies[2].body.ratio, '16:9');
    assert.equal(submittedBodies[2].body.aspect_ratio, undefined);
    assert.equal(submittedBodies[2].body.duration, 5);
    assert.equal(submittedBodies[3].body.ratio, undefined);
    assert.equal(submittedBodies[3].body.duration, 5);
    assert.deepEqual(submittedBodies[3].body.content, [{ type: 'text', text: 'Anime schoolgirl dancing energetically' }]);
    assert.deepEqual(pollUrls, [
        'https://api.example.com/v1/videos/generations/task-minimax-h3-1',
        'https://api.example.com/v1/videos/generations/tasks/task-minimax-h3-1',
        'https://cdn.example.com/minimax-h3.mp4',
    ]);
    assert.equal(result.generatedFile.kind, 'generated-video');
    const stat = await fs.stat(result.generatedFile.filePath);
    assert.ok(stat.size > 0);
});

test('MiniMax-H3 retries with an auto-filled resolution when the endpoint requires one', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saki-video-resolution-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const submittedBodies = [];
    const httpClient = {
        async post(url, body) {
            submittedBodies.push({ url, body: structuredClone(body) });
            if (!body.resolution) {
                const err = new Error('resolution is required for MiniMax-H3');
                err.response = { status: 400, data: { error: { message: 'resolution is required for MiniMax-H3' } } };
                throw err;
            }
            return { data: { task_id: 'mm-res-task-1' } };
        },
        async get(url) {
            if (url.endsWith('/videos/generations/mm-res-task-1')) {
                return { status: 400, data: { error: { message: 'API not found' } } };
            }
            if (url.includes('/tasks/mm-res-task-1')) {
                return { status: 200, data: { status: 'succeeded', content: { video_url: 'https://cdn.example.com/mm-res.mp4' } } };
            }
            if (url === 'https://cdn.example.com/mm-res.mp4') {
                return { status: 200, headers: { 'content-type': 'video/mp4' }, data: SAMPLE_MP4 };
            }
            throw new Error(`Unexpected GET ${url}`);
        },
    };

    const result = await generateVideoWithConfiguredProvider({
        prompt: 'Anime-style girl dancing, full body, cheerful',
        requestedDuration: 5,
        requestedAspectRatio: '16:9',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.example.com/v1',
            customVideoKey: 'test-key',
            customVideoModel: 'MiniMax-H3',
            customVideoProtocol: 'openai-videos',
        },
        httpClient,
        reportsDir: tmpDir,
        pollIntervalMs: 1,
        pollTimeoutMs: 2000,
        buildDownloadableFile: async (filePath) => ({
            name: path.basename(filePath),
            filePath,
            downloadUrl: `/api/download/${path.basename(filePath)}`,
        }),
    });

    assert.equal(result.error, undefined);
    assert.equal(submittedBodies[0].body.resolution, undefined);
    assert.equal(submittedBodies[1].body.resolution, '1080p');
    assert.equal(submittedBodies[1].body.duration, 5);
    assert.equal(submittedBodies[1].body.prompt, 'Anime-style girl dancing, full body, cheerful');
});

test('resolution retry prefers the value advertised by the API error', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saki-video-resolution-adv-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const submittedBodies = [];
    const httpClient = {
        async post(url, body) {
            submittedBodies.push({ url, body: structuredClone(body) });
            if (body.resolution !== '720p') {
                const err = new Error('invalid resolution, supported values are 720p');
                err.response = { status: 400, data: { error: { message: 'invalid resolution, supported values are 720p' } } };
                throw err;
            }
            return { data: { task_id: 'mm-res-task-2' } };
        },
        async get(url) {
            if (url.endsWith('/videos/generations/mm-res-task-2')) {
                return { status: 400, data: { error: { message: 'API not found' } } };
            }
            if (url.includes('/tasks/mm-res-task-2')) {
                return { status: 200, data: { status: 'succeeded', content: { video_url: 'https://cdn.example.com/mm-res2.mp4' } } };
            }
            if (url === 'https://cdn.example.com/mm-res2.mp4') {
                return { status: 200, headers: { 'content-type': 'video/mp4' }, data: SAMPLE_MP4 };
            }
            throw new Error(`Unexpected GET ${url}`);
        },
    };

    const result = await generateVideoWithConfiguredProvider({
        prompt: 'A paper lantern drifting on a river',
        requestedResolution: '1080p',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.example.com/v1',
            customVideoKey: 'test-key',
            customVideoModel: 'MiniMax-H3',
            customVideoProtocol: 'openai-videos',
        },
        httpClient,
        reportsDir: tmpDir,
        pollIntervalMs: 1,
        pollTimeoutMs: 2000,
        buildDownloadableFile: async (filePath) => ({
            name: path.basename(filePath),
            filePath,
            downloadUrl: `/api/download/${path.basename(filePath)}`,
        }),
    });

    assert.equal(result.error, undefined);
    assert.equal(submittedBodies[0].body.resolution, '1080p');
    assert.equal(submittedBodies[1].body.resolution, '720p');
});

test('duration parsing, empty-string fallback, allowed duration retry, and missing duration auto-fill', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saki-video-duration-test-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    // Case 1: requestedDuration "" falls back to customVideoDuration, "5s" parses to 5,
    // and 400 "invalid duration: supported values are 6 or 10" retries with duration=6.
    const bodies1 = [];
    const httpClient1 = {
        async post(url, body) {
            bodies1.push(structuredClone(body));
            if (bodies1.length === 1) {
                throw {
                    response: {
                        status: 400,
                        data: { error: { message: 'invalid duration: supported values are 6 or 10' } },
                    },
                };
            }
            return {
                status: 200,
                data: { status: 'succeeded', video_url: 'https://cdn.example.com/dur-6.mp4' },
            };
        },
        async get(url) {
            if (url === 'https://cdn.example.com/dur-6.mp4') {
                return { status: 200, headers: { 'content-type': 'video/mp4' }, data: SAMPLE_MP4 };
            }
            throw new Error(`Unexpected GET ${url}`);
        },
    };

    const res1 = await generateVideoWithConfiguredProvider({
        prompt: 'A cat jumping',
        requestedDuration: '',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.example.com/v1',
            customVideoKey: 'test-key',
            customVideoModel: 'MiniMax-H3',
            customVideoProtocol: 'openai-videos',
            customVideoDuration: '5s',
        },
        httpClient: httpClient1,
        reportsDir: tmpDir,
        pollIntervalMs: 1,
        pollTimeoutMs: 2000,
        buildDownloadableFile: async (filePath) => ({
            name: path.basename(filePath),
            filePath,
            downloadUrl: `/api/download/${path.basename(filePath)}`,
        }),
    });

    assert.equal(res1.error, undefined);
    assert.equal(bodies1.length, 2);
    assert.equal(bodies1[0].duration, 5);
    assert.equal(bodies1[1].duration, 6);

    // Case 2: duration omitted initially, 400 "duration must be a positive integer" auto-fills duration=5.
    const bodies2 = [];
    const httpClient2 = {
        async post(url, body) {
            bodies2.push(structuredClone(body));
            if (bodies2.length === 1) {
                throw {
                    response: {
                        status: 400,
                        data: { error: { message: 'duration must be a positive integer' } },
                    },
                };
            }
            return {
                status: 200,
                data: { status: 'succeeded', video: { url: 'https://cdn.example.com/dur-5.mp4' } },
            };
        },
        async get(url) {
            if (url === 'https://cdn.example.com/dur-5.mp4') {
                return { status: 200, headers: { 'content-type': 'video/mp4' }, data: SAMPLE_MP4 };
            }
            throw new Error(`Unexpected GET ${url}`);
        },
    };

    const res2 = await generateVideoWithConfiguredProvider({
        prompt: 'A bird flying',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.example.com/v1',
            customVideoKey: 'test-key',
            customVideoModel: 'MiniMax-H3',
            customVideoProtocol: 'openai-videos',
        },
        httpClient: httpClient2,
        reportsDir: tmpDir,
        pollIntervalMs: 1,
        pollTimeoutMs: 2000,
        buildDownloadableFile: async (filePath) => ({
            name: path.basename(filePath),
            filePath,
            downloadUrl: `/api/download/${path.basename(filePath)}`,
        }),
    });

    assert.equal(res2.error, undefined);
    assert.equal(bodies2.length, 2);
    assert.equal(bodies2[0].duration, undefined);
    assert.equal(bodies2[1].duration, 5);
});

test('Cloudwise Seedance async task submission, polling, and MP4 artifact persistence', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saki-video-test-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const calls = [];
    let pollCount = 0;
    const httpClient = {
        async post(url, body, options) {
            calls.push({ method: 'POST', url, body, auth: options?.headers?.Authorization });
            return { data: { task_id: 'seedance-task-42' } };
        },
        async get(url, options) {
            calls.push({ method: 'GET', url, auth: options?.headers?.Authorization });
            if (url.endsWith('/tasks/seedance-task-42')) {
                pollCount += 1;
                if (pollCount === 1) return { status: 200, data: { status: 'running' } };
                return {
                    status: 200,
                    data: {
                        status: 'succeeded',
                        content: { video_url: 'https://cdn.cloudwise.test/result.mp4' },
                    },
                };
            }
            if (url === 'https://cdn.cloudwise.test/result.mp4') {
                return {
                    status: 200,
                    headers: { 'content-type': 'video/mp4' },
                    data: SAMPLE_MP4,
                };
            }
            throw new Error(`Unexpected GET ${url}`);
        },
    };

    const result = await generateVideoWithConfiguredProvider({
        prompt: 'A glowing paper lantern drifting across a quiet river',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.cloudwise.ai',
            customVideoKey: 'ak_main_test',
            customVideoModel: 'dreamina-seedance-2-5-260628',
            customVideoDuration: 5,
            customVideoAspectRatio: '16:9',
        },
        chatId: 'chat1',
        assistantMsgId: 'msg1',
        reportsDir: tmpDir,
        buildDownloadableFile: async (filePath) => ({
            name: path.basename(filePath),
            filePath,
            downloadUrl: `/api/files/download?path=${encodeURIComponent(filePath)}`,
        }),
        httpClient,
        pollIntervalMs: 10,
        pollTimeoutMs: 2000,
    });

    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'https://api.cloudwise.ai/api/v1/aiproducts/video/seedance');
    assert.equal(calls[0].auth, 'Bearer ak_main_test');
    assert.equal(calls[0].body.model, 'dreamina-seedance-2-5-260628');
    assert.equal(calls[0].body.duration, 5);
    assert.equal(calls[0].body.aspect_ratio, '16:9');
    assert.equal(calls[1].url, 'https://api.cloudwise.ai/api/v1/aiproducts/video/seedance/tasks/seedance-task-42');
    assert.equal(calls[2].url, 'https://api.cloudwise.ai/api/v1/aiproducts/video/seedance/tasks/seedance-task-42');
    assert.equal(result.taskId, 'seedance-task-42');
    assert.equal(result.generatedFile.kind, 'generated-video');
    assert.equal(result.generatedFile.mimeType, 'video/mp4');
    assert.match(result.generatedFile.name, /\.mp4$/);
    assert.deepEqual(await fs.readFile(result.generatedFile.filePath), SAMPLE_MP4);
});

test('Cloudwise Smart Router selects model when customVideoModel is auto', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saki-video-auto-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const posts = [];
    const httpClient = {
        async post(url, body, options) {
            posts.push({ url, body, auth: options?.headers?.Authorization });
            if (url.endsWith('/models/select')) {
                return { data: { model_id: 'seedance-1-5-pro-251215' } };
            }
            return { data: { task_id: 'task-auto-1' } };
        },
        async get(url) {
            if (url.endsWith('/tasks/task-auto-1')) {
                return { status: 200, data: { status: 'succeeded', video_url: 'https://cdn.cloudwise.test/auto.mp4' } };
            }
            return { status: 200, headers: { 'content-type': 'video/mp4' }, data: SAMPLE_MP4 };
        },
    };

    const result = await generateVideoWithConfiguredProvider({
        prompt: 'A cat playing piano',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.cloudwise.ai/api/v1',
            customVideoKey: 'ak_main_test',
            customVideoRouterKey: 'ak_router_test',
            customVideoModel: 'auto',
        },
        reportsDir: tmpDir,
        buildDownloadableFile: async (filePath) => ({ name: path.basename(filePath), filePath, downloadUrl: '/api/files/download?path=x' }),
        httpClient,
        pollIntervalMs: 10,
        pollTimeoutMs: 2000,
    });

    assert.equal(posts[0].url, 'https://api.cloudwise.ai/api/v1/models/select');
    assert.equal(posts[0].auth, 'Bearer ak_router_test');
    assert.equal(posts[0].body.task_type, 'video_generation');
    assert.equal(posts[1].url, 'https://api.cloudwise.ai/api/v1/aiproducts/video/seedance');
    assert.equal(posts[1].body.model, 'seedance-1-5-pro-251215');
    assert.equal(result.model, 'seedance-1-5-pro-251215');
});

test('OpenAI-compatible video endpoint falls back from /videos/generations to /videos and reports failures', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'saki-video-oai-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const httpClient = {
        async post(url) {
            if (url.endsWith('/videos/generations')) {
                const err = new Error('Not Found');
                err.response = { status: 404 };
                throw err;
            }
            return { data: { data: [{ url: 'https://cdn.oai.test/clip.mp4' }] } };
        },
        async get() {
            return { status: 200, headers: { 'content-type': 'video/mp4' }, data: SAMPLE_MP4 };
        },
    };

    const result = await generateVideoWithConfiguredProvider({
        prompt: 'Ocean waves in morning sunlight',
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.example.com/v1',
            customVideoKey: 'sk-test',
            customVideoModel: 'sora-2',
        },
        reportsDir: tmpDir,
        buildDownloadableFile: async (filePath) => ({ name: path.basename(filePath), filePath, downloadUrl: '/api/files/download?path=y' }),
        httpClient,
    });

    assert.equal(result.generatedFile.kind, 'generated-video');
    assert.equal(result.error, undefined);

    const disabled = await generateVideoWithConfiguredProvider({
        prompt: 'test',
        config: { videoProvider: 'none' },
    });
    assert.match(disabled.observation, /^Error:/);
});

test('agent tool registry and capability profile expose generateVideo only when enabled', () => {
    const disabledTools = createToolRegistry({ videoEnabled: false });
    assert.equal(disabledTools.has('generatevideo'), false);

    const enabledTools = createToolRegistry({ videoEnabled: true });
    assert.equal(enabledTools.has('generatevideo'), true);

    const profileDisabled = buildCapabilityProfile({ config: { videoProvider: 'none' } });
    assert.match(profileDisabled, /Video generation: disabled in settings\./);

    const profileEnabled = buildCapabilityProfile({
        config: {
            videoProvider: 'custom',
            customVideoUrl: 'https://api.cloudwise.ai/api/v1',
            customVideoKey: 'ak_x',
            customVideoModel: 'dreamina-seedance-2-5-260628',
        },
    });
    assert.match(profileEnabled, /Video generation: enabled via custom video API \(dreamina-seedance-2-5-260628\)\./);
});
