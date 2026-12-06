'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
    createToolRegistry,
    parseToolCalls,
    normalizeRespondText,
    formatToolCallForHistory,
    stripParsedToolCalls,
    detectMalformedToolCall,
    stripLeakedToolSyntax,
} = require('../services/agentTools.js');
const { parseModelToolMarkup, cleanSavedToolMarkup } = require('../services/modelToolMarkup');

it('recovers bare search markup while preserving quoted tool examples and ignoring unsupported actions', () => {
    const tools = createToolRegistry();
    const search = '<tool_call>search(query:<arg_value>NVIDIA Jensen Huang CEO</arg_value>)';
    const quoted = '\x60' + search + '\x60\n\n~~~text\n' + search + '\n~~~\n';
    const raw = quoted + '我来查。' + search + '<toolcall>search(query:<arg_value>英伟达 CEO</arg_value>)</toolcall>'
        + '<toolcall>terminal(command:<arg_value>example</arg_value>)';
    assert.deepEqual(parseToolCalls(raw, tools).map(call => [call.name, ...call.parsedArgs]), [
        ['search', 'NVIDIA Jensen Huang CEO'], ['search', '英伟达 CEO'],
    ]);
    assert.equal(parseModelToolMarkup(raw).text, quoted + '我来查。');
    assert.deepEqual(parseToolCalls('<think>' + search + '</think>', tools), []);
    assert.deepEqual(parseToolCalls('Tool: respond("Example ' + search + '")', tools).map(call => call.name), ['respond']);
});

it('cleans historical assistant dialogue without editing user quotes or tool activity', () => {
    const search = '<toolcall>search(query:<arg_value>test</arg_value>)';
    const user = { role: 'user', content: search };
    const action = { type: 'action', data: { type: 'search' }, observation: 'failed' };
    const assistant = { role: 'assistant', parts: [{ type: 'text', content: '我先查。' + search }, action] };
    const [savedUser, savedAssistant] = cleanSavedToolMarkup([user, assistant]);
    assert.equal(savedUser, user);
    assert.equal(savedAssistant.parts[0].content, '我先查。');
    assert.equal(savedAssistant.parts[1], action);
    assert.match(assistant.parts[0].content, /<toolcall>/);
});

it('parses and strips DeepSeek DSML tool markup across pipe variants', () => {
    const tools = createToolRegistry();
    const dsml = '< | | DSML | | calls> < | | DSML | | invoke name="readFile"> < | | DSML | | parameter name="path" string="true">D:\\Saki-AI\\backend\\services\\videoGeneration.js</ | | DSML | | parameter> </ | | DSML | | invoke> </ | | DSML | | calls>';
    const fullWidth = '我先看看代码。<｜DSML｜function_calls><｜DSML｜invoke name="listDir"><｜DSML｜parameter name="path" string="true">.</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜function_calls>';

    assert.deepEqual(parseToolCalls(dsml, tools).map(call => [call.name, call.parsedArgs[0]]), [
        ['readFile', 'D:\\Saki-AI\\backend\\services\\videoGeneration.js'],
    ]);
    assert.deepEqual(parseToolCalls(fullWidth, tools).map(call => [call.name, call.parsedArgs[0]]), [
        ['listDir', '.'],
    ]);
    assert.equal(parseModelToolMarkup(dsml).text.trim(), '');
    assert.equal(parseModelToolMarkup(fullWidth).text, '我先看看代码。');
    assert.equal(parseModelToolMarkup('说明：< | | DSML | | calls', true).text, '说明：');
    assert.deepEqual(parseToolCalls('```\n' + dsml + '\n```', tools), []);

    const [cleaned] = cleanSavedToolMarkup([{ role: 'assistant', content: '结果：' + dsml }]);
    assert.equal(cleaned.content, '结果：');
});
const { compactLoopMessages } = require('../services/agentContext.js');
const {
    nativeToolsFromRegistry,
    createNativeCallAccumulator,
    supportsNativeTools,
    isToolSchemaRejection,
    isReasoningContentRejection,
    stripReasoningContentFromMessages,
    appendToolTurnExchange,
    appendToolExchange,
    alignNativeToolHistory,
    recordDeferredNativeRespond,
    toOllamaMessage,
    buildAgentSystemText,
    NATIVE_PROTOCOL_NOTE,
} = require('../services/nativeToolCalling.js');

function registry() {
    return createToolRegistry({ searchEnabled: true, memoryEnabled: true });
}

describe('agent system instructions', () => {
    it('initializes native instructions without conversation history', () => {
        assert.equal(buildAgentSystemText('System instructions', true), `System instructions\n\n${NATIVE_PROTOCOL_NOTE}`);
    });

    it('appends the native protocol after separating conversation history', () => {
        const prompt = 'System instructions\n\n## Conversation History:\nUser: private history';
        assert.equal(buildAgentSystemText(prompt, true), `System instructions\n\n${NATIVE_PROTOCOL_NOTE}`);
        assert.equal(buildAgentSystemText(prompt, false), 'System instructions');
    });

    it('preserves the text protocol when native tools are disabled', () => {
        assert.equal(buildAgentSystemText('System instructions', false), 'System instructions');
    });

    it('switches protocols when native tool support changes between turns', () => {
        const prompt = 'System instructions';
        assert.match(buildAgentSystemText(prompt, true), /native function-calling channel/i);
        assert.doesNotMatch(buildAgentSystemText(prompt, false), /native function-calling channel/i);
    });
});

describe('legacy action parsing', () => {
    it('parses positional and named arguments emitted by small Ollama models', () => {
        const tools = registry();
        const positional = parseToolCalls('listDir(".", 20, 0)', tools);
        const named = parseToolCalls('Tool: listDir(path=".", limit=20, offset=0)', tools);
        const namedRespond = parseToolCalls('Tool: respond(text="done")', tools);
        const namedWrite = parseToolCalls('Tool: writeFile(path="notes.txt", content="hello")', tools);
        const unknownReadArg = parseToolCalls('Tool: readFile(path="notes.txt", start=1)', tools);
        assert.deepEqual(positional[0].parsedArgs, ['.', '20', '0']);
        assert.deepEqual(named[0].parsedArgs, ['.', '20', '0', '']);
        assert.deepEqual(namedRespond[0].parsedArgs, ['done']);
        assert.deepEqual(namedWrite[0].parsedArgs, ['notes.txt', 'hello', '']);
        assert.match(unknownReadArg[0].error, /Unknown or repeated argument/);
    });

    it('rejects unknown named arguments and ignores fenced examples', () => {
        const tools = registry();
        const [invalid] = parseToolCalls('Tool: listDir(path=".", surprise=1)', tools);
        assert.match(invalid.error, /Unknown or repeated argument/);
        assert.equal(parseToolCalls('```text\\nlistDir(".")\\n```', tools).length, 0);
    });

    it('parses multiline JSON arguments without splitting nested commas', () => {
        const tools = registry();
        const [call] = parseToolCalls('Tool: updateTodo({\n  "title": "Inspect",\n  "items": [{"id":"one", "text":"a,b", "status":"pending"}]\n})', tools);
        assert.equal(call.parsedArgs.length, 1);
        assert.doesNotThrow(() => JSON.parse(call.parsedArgs[0]));
    });
});

describe('native tool schemas', () => {
    it('offers autonomous web lookup even with legacy search disabled', () => {
        for (const options of [{}, { searchEnabled: false }]) {
            const tools = createToolRegistry(options);
            const names = nativeToolsFromRegistry(tools).tools.map(tool => tool.function.name);
            assert.ok(names.includes('search'));
            assert.ok(names.includes('verifyClaim'));
            assert.equal(parseToolCalls('Tool: search("latest release")', tools)[0].name, 'search');
        }
    });
    it('offers drawing without a per-message toggle only when configured', () => {
        const enabled = createToolRegistry({ drawingEnabled: true });
        assert.ok(enabled.has('draw'));
        assert.match(enabled.get('draw').description, /only when the user requests image creation/);
        assert.ok(nativeToolsFromRegistry(enabled).tools.some(tool => tool.function.name === 'draw'));
        assert.equal(createToolRegistry({ drawingEnabled: false }).has('draw'), false);
    });

    it('skips aliases and keeps file content required', () => {
        const { tools, names } = nativeToolsFromRegistry(registry());
        assert.equal(tools.some(tool => tool.function.name === 'todo'), false);
        const writeFile = tools.find(tool => tool.function.name === 'writeFile');
        assert.ok(writeFile.function.parameters.required.includes('content'));
        assert.equal(writeFile.function.parameters.required.includes('expectedHash'), false);
        assert.equal(names.get('readFile'), 'readfile');
    });

    it('preserves an MCP input schema and a legal provider name', () => {
        const source = createToolRegistry({
            mcpTools: [{
                serverName: 'docs.api',
                name: 'lookup',
                description: 'Look up a document',
                inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
            }],
        });
        const { tools, names } = nativeToolsFromRegistry(source);
        const mcp = tools.find(tool => tool.function.name.startsWith('mcp_'));
        assert.match(mcp.function.name, /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/);
        assert.deepEqual(mcp.function.parameters.required, ['id']);
        assert.equal(source.get(names.get(mcp.function.name)).mcp.toolName, 'lookup');
    });
});

describe('native call accumulation', () => {
    it('assembles streamed OpenAI fragments into executor arguments', () => {
        const built = nativeToolsFromRegistry(registry());
        const calls = createNativeCallAccumulator(built.names);
        calls.addOpenAI([{ index: 0, id: 'call_1', function: { name: 'read', arguments: '' } }]);
        calls.addOpenAI([{ index: 0, function: { name: 'File', arguments: '{"path":' } }]);
        calls.addOpenAI([{ index: 0, function: { arguments: '"notes.txt"}' } }]);
        const [match] = calls.toMatches(registry());
        assert.equal(match.name, 'readFile');
        assert.deepEqual(match.parsedArgs.slice(0, 1), ['notes.txt']);
        assert.equal(match.callId, 'call_1');
        assert.equal(match.providerName, 'readFile');
    });

    it('keeps one Ollama snapshot instead of duplicating repeated chunks', () => {
        const built = nativeToolsFromRegistry(registry());
        const calls = createNativeCallAccumulator(built.names);
        const chunk = [{ function: { name: 'listDir', arguments: { path: '.' } } }];
        calls.addOllama(chunk);
        calls.addOllama(chunk);
        assert.equal(calls.toMatches(registry()).length, 1);
    });

    it('reports malformed arguments without throwing', () => {
        const built = nativeToolsFromRegistry(registry());
        const calls = createNativeCallAccumulator(built.names);
        calls.addAnthropic({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'respond' } });
        calls.addAnthropic({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"text":' } });
        const [match] = calls.toMatches(registry());
        assert.match(match.error, /Invalid native tool arguments/);
        assert.equal(match.parsedArgs.length, 0);
    });
});

describe('provider tool history', () => {
    it('records an OpenAI call and result as one complete pair', () => {
        const messages = [];
        const ok = appendToolExchange(messages, 'openai', {
            match: { native: true, callId: 'call_9', providerName: 'listDir', name: 'listDir', rawArgs: '{"path":"."}' },
            observation: 'a.txt',
        });
        assert.equal(ok, true);
        assert.equal(messages[1].role, 'tool');
        assert.equal(messages[1].tool_call_id, messages[0].tool_calls[0].id);
    });

    it('drops an orphaned tool result before the next request', () => {
        const aligned = alignNativeToolHistory([
            { role: 'user', content: 'task' },
            { role: 'tool', tool_call_id: 'missing', content: 'orphan' },
        ], 'openai');
        assert.deepEqual(aligned, [{ role: 'user', content: 'task' }]);
    });

    it('keeps a complete Anthropic tool_use and tool_result group', () => {
        const messages = [{
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_1', name: 'listDir', input: { path: '.' } }],
        }, {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }],
        }];
        assert.equal(alignNativeToolHistory(messages, 'anthropic').length, 2);
        messages.pop();
        assert.equal(alignNativeToolHistory(messages, 'anthropic').length, 0);
    });

    it('records a dropped native respond without inventing an answer', () => {
        const openai = [];
        const recorded = recordDeferredNativeRespond(openai, 'openai', [{
            name: 'respond',
            native: true,
            callId: 'call_respond',
            rawArgs: '{"content":"invented"}',
        }]);
        assert.equal(recorded, 1);
        assert.equal(openai[0].tool_calls[0].id, 'call_respond');
        assert.match(openai[1].content, /not executed/i);
        assert.doesNotMatch(openai[1].content, /invented/);

        const anthropic = [];
        recordDeferredNativeRespond(anthropic, 'anthropic', [{
            name: 'respond',
            native: true,
            callId: 'toolu_respond',
            rawArgs: '{"content":"invented"}',
        }]);
        assert.equal(anthropic[1].content[0].type, 'tool_result');
        assert.equal(anthropic[1].content[0].tool_use_id, 'toolu_respond');
    });

    it('converts OpenAI history into an Ollama-legal payload', () => {
        const converted = toOllamaMessage({
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'listDir', arguments: '{"path":"."}' } }],
        });
        assert.equal(converted.content, '');
        assert.deepEqual(converted.tool_calls[0].function.arguments, { path: '.' });
        assert.equal(toOllamaMessage({ role: 'tool', name: 'listDir', content: 'ok' }).tool_name, 'listDir');
    });

    it('recognizes schema rejection and unsupported providers', () => {
        assert.equal(supportsNativeTools('github'), true);
        assert.equal(supportsNativeTools('lmstudio'), false);
        assert.equal(isToolSchemaRejection({ response: { status: 400, data: { error: { message: 'tools parameter is unsupported' } } } }), true);
        assert.equal(isToolSchemaRejection({ response: { status: 500, data: { message: 'tools unavailable' } } }), false);
    });
});

describe('native history compaction', () => {
    it('does not split a tool call from its result', () => {
        const messages = [
            { role: 'user', content: '## Current Task:\nkeep me' },
            ...Array.from({ length: 8 }, (_, index) => ({ role: 'user', content: `older ${index} ${'x'.repeat(8000)}` })),
            { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'listDir', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'call_1', content: 'result' },
        ];
        const result = compactLoopMessages(messages, { budgetTokens: 1000, currentTask: 'keep me' });
        assert.equal(result.compressed, true);
        const callIndex = messages.findIndex(message => message.tool_calls);
        assert.equal(messages[callIndex + 1].role, 'tool');
        assert.equal(messages.some(message => message.role === 'tool' && messages[messages.indexOf(message) - 1]?.tool_calls?.[0]?.id !== message.tool_call_id), false);
    });
});

describe('respond newline decoding and normalization', () => {
    it('decodes \\n in single-quoted and fallback double-quoted tool args without mangling Windows paths', () => {
        const tools = registry();
        const [singleQuoted] = parseToolCalls("Tool: respond('First\\n\\n## Heading')", tools);
        assert.equal(singleQuoted.parsedArgs[0], 'First\n\n## Heading');

        const [invalidJsonFallback] = parseToolCalls('Tool: respond("It\\\'s fine\\n\\n- item")', tools);
        assert.equal(invalidJsonFallback.parsedArgs[0], "It's fine\n\n- item");

        const [winPath] = parseToolCalls('Tool: readFile("C:\\Users\\new\\notes.txt")', tools);
        assert.equal(winPath.parsedArgs[0], 'C:\\Users\\new\\notes.txt');
    });

    it('normalizes double-escaped newlines in respond payloads while preserving inline code and paths', () => {
        const raw = '[expression:think.png]\\n内容\\n\\n## 标题\\n1. 条目\\n   - 子条目 `\\n` 与 C:\\new\\a.txt\\n[expression:ok.png]';
        assert.equal(
            normalizeRespondText(raw),
            '[expression:think.png]\n内容\n\n## 标题\n1. 条目\n   - 子条目 `\\n` 与 C:\\new\\a.txt\n[expression:ok.png]'
        );
    });
});

describe('DeepSeek long-task robustness', () => {
    it('parses and strips hybrid toolName(<｜DSML｜parameter ...>) and unclosed trailing DSML invocations', () => {
        const tools = registry();
        const hybrid = 'terminal(<｜DSML｜parameter name="command" string="true">cd /opt/saki-ai/data/uploads && python3 - <<\'EOF\'\nprint(1)\nEOF</｜DSML｜parameter>)';
        const hybridParsed = parseToolCalls(hybrid, tools);
        assert.equal(hybridParsed.length, 1);
        assert.equal(hybridParsed[0].name, 'terminal');
        assert.match(hybridParsed[0].parsedArgs[0], /python3/);
        assert.equal(parseModelToolMarkup(`先检查文件\n${hybrid}`).text.trim(), '先检查文件');

        const unclosedInvoke = '<｜DSML｜function_calls><｜DSML｜invoke name="readFile"><｜DSML｜parameter name="path" string="true">notes.md</｜DSML｜parameter>';
        const recovered = parseToolCalls(unclosedInvoke, tools);
        assert.equal(recovered.length, 1);
        assert.equal(recovered[0].name, 'readFile');
        assert.equal(recovered[0].parsedArgs[0], 'notes.md');
    });

    it('parses and strips DeepSeek <｜tool▁call▁begin｜> token markup and <tool_call> JSON', () => {
        const tools = registry();
        const dsToken = '分析中。<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>readFile\n```json\n{"path":"slides.pptx","startLine":1,"endLine":50}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>';
        const calls = parseToolCalls(dsToken, tools);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].name, 'readFile');
        assert.deepEqual(calls[0].parsedArgs, ['slides.pptx', '1', '50']);
        assert.equal(parseModelToolMarkup(dsToken).text, '分析中。');

        const jsonToolCall = '<tool_call>{"name":"listDir","arguments":{"path":"data/uploads"}}</tool_call>';
        const jsonCalls = parseToolCalls(jsonToolCall, tools);
        assert.equal(jsonCalls.length, 1);
        assert.equal(jsonCalls[0].name, 'listDir');
        assert.equal(jsonCalls[0].parsedArgs[0], 'data/uploads');
    });

    it('detects leaked or truncated malformed tool calls while ignoring code fences', () => {
        const tools = registry();
        const leakedBare = 'terminal(cd /opt/saki-ai/data/uploads && python3 - <<\'EOF\'\nimport zipfile\nEOF 60';
        const leakedResult = detectMalformedToolCall(leakedBare, tools);
        assert.equal(leakedResult.detected, true);
        assert.equal(leakedResult.toolName, 'terminal');

        const truncatedDsml = '我来看看\n<｜DSML｜function_calls><｜DSML｜invoke name="terminal"><｜DSML｜parameter name="command">python3 -c "print(1';
        const dsmlResult = detectMalformedToolCall(truncatedDsml, tools);
        assert.equal(dsmlResult.detected, true);
        assert.equal(dsmlResult.reason, 'malformed_dsml');

        const codeExample = '```bash\nterminal(ls -la)\n```\n普通回答完成。';
        assert.equal(detectMalformedToolCall(codeExample, tools).detected, false);
        assert.equal(detectMalformedToolCall('这里是最终分析总结，不需要再调用工具。', tools).detected, false);
    });

    it('formats canonical history lines and strips executed calls from preface', () => {
        const tools = registry();
        const raw = '我先看一下。\n<｜DSML｜function_calls><｜DSML｜invoke name="terminal"><｜DSML｜parameter name="command" string="true">ls -la</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜function_calls>';
        const calls = parseToolCalls(raw, tools);
        assert.equal(calls.length, 1);
        assert.equal(formatToolCallForHistory(calls[0], tools.get('terminal')), 'Tool: terminal("ls -la")');
        assert.equal(parseModelToolMarkup(stripParsedToolCalls(raw, calls)).text.trim(), '我先看一下。');
    });

    it('enables native tools for custom provider and preserves reasoning_content across multi-tool DeepSeek turns', () => {
        assert.equal(supportsNativeTools('custom'), true);
        assert.equal(supportsNativeTools('deepseek'), true);

        const messages = [{ role: 'user', content: 'analyze files' }];
        const ok = appendToolTurnExchange(messages, 'deepseek', {
            entries: [
                {
                    match: { native: true, callId: 'call_1', providerName: 'readFile', name: 'readFile', rawArgs: '{"path":"a.md"}' },
                    observation: 'file a',
                },
                {
                    match: { native: true, callId: 'call_2', providerName: 'terminal', name: 'terminal', rawArgs: '{"command":"ls"}' },
                    observation: 'file b',
                },
            ],
            assistantText: '',
            reasoningContent: 'Need to inspect both files first.',
            model: 'deepseek-reasoner',
            hadReasoningContent: true,
        });
        assert.equal(ok, true);
        assert.equal(messages.length, 4); // 1 user + 1 assistant + 2 tool results
        assert.equal(messages[1].role, 'assistant');
        assert.equal(messages[1].reasoning_content, 'Need to inspect both files first.');
        assert.equal(messages[1].tool_calls.length, 2);
        assert.equal(messages[2].name, 'readFile');
        assert.equal(messages[3].name, 'terminal');
        assert.deepEqual(alignNativeToolHistory(messages, 'deepseek'), messages);

        // Also preserves reasoning_content for DeepSeek models routed through custom provider.
        const customMsgs = [];
        appendToolTurnExchange(customMsgs, 'custom', {
            entries: [{ match: { native: true, callId: 'call_3', providerName: 'listDir', name: 'listDir', rawArgs: '{}' }, observation: 'ok' }],
            reasoningContent: 'thinking...',
            model: 'deepseek-v3.2',
            hadReasoningContent: true,
        });
        assert.equal(customMsgs[0].reasoning_content, 'thinking...');

        // Detects proxy rejection of reasoning_content (distinct from missing reasoning_content) and strips cleanly.
        assert.equal(isReasoningContentRejection({ response: { status: 400, data: { error: { message: 'Extra inputs are not permitted: reasoning_content' } } } }), true);
        assert.equal(isReasoningContentRejection({ response: { status: 400, data: { error: { message: 'Missing `reasoning_content` field in the assistant message' } } } }), false);
        assert.equal(stripReasoningContentFromMessages(customMsgs), 1);
        assert.equal(Object.hasOwn(customMsgs[0], 'reasoning_content'), false);
    });

    it('strips XML <call>, <invoke>, <function_calls>, <tool_call id="...">, and multiline partial tails', () => {
        const tools = registry();
        const invokeXml = '我先读一下。\n<function_calls><invoke name="readFile"><parameter name="path">notes.md</parameter></invoke></function_calls>';
        const invokeParsed = parseToolCalls(invokeXml, tools);
        assert.equal(invokeParsed.length, 1);
        assert.equal(invokeParsed[0].name, 'readFile');
        assert.equal(invokeParsed[0].parsedArgs[0], 'notes.md');
        assert.equal(parseModelToolMarkup(invokeXml).text.trim(), '我先读一下。');

        const attrToolCall = '结果如下：<tool_call id="call_abc">{"name":"listDir","arguments":{"path":"."}}</tool_call>';
        assert.equal(parseModelToolMarkup(attrToolCall).text.trim(), '结果如下：');

        const gemmaCall = '查询中<call:search{query:天气}></call:search>';
        assert.equal(parseModelToolMarkup(gemmaCall).text.trim(), '查询中');

        const callNameXml = '执行中\n<call name="terminal">{"command":"ls"}</call>';
        assert.equal(parseModelToolMarkup(callNameXml).text.trim(), '执行中');

        // Holds back incomplete multiline XML/DSML fragments during streaming.
        assert.equal(parseModelToolMarkup('分析中\n<tool_call\nid="call_1"', true).text.trim(), '分析中');
        assert.equal(parseModelToolMarkup('分析中\n<invoke name="readFile">\n<parameter name="path"', true).text.trim(), '分析中');

        const [cleanedMsg] = cleanSavedToolMarkup([{ role: 'assistant', content: invokeXml }]);
        assert.equal(cleanedMsg.content, '我先读一下。');
    });

    it('catches Markdown-wrapped, bare, zero-arg, JSON, XML, and fenced-only leaked tool calls', () => {
        const tools = registry();

        // Markdown-wrapped Tool: calls are parsed instead of leaking.
        const mdWrapped = '**Tool:** readFile("README.md")\n- Tool: listSkills()';
        const mdCalls = parseToolCalls(mdWrapped, tools);
        assert.deepEqual(mdCalls.map(c => c.name), ['readFile', 'listSkills']);

        // Malformed / leaked patterns not parsed as valid Tool: calls.
        assert.deepEqual(detectMalformedToolCall('好呀，我先读：\nreadFile(path="a.md")', tools), {
            detected: true,
            reason: 'bare_tool_call',
            toolName: 'readFile',
        });
        assert.equal(detectMalformedToolCall('listSkills()', tools).reason, 'bare_tool_call');
        assert.equal(detectMalformedToolCall('terminal("ls")\n下一步继续', tools).reason, 'bare_tool_call');
        assert.equal(detectMalformedToolCall('Tool: listSkills', tools).detected, true);
        assert.equal(detectMalformedToolCall('{"name":"terminal","arguments":{"command":"ls"}}', tools).detected, true);
        assert.equal(detectMalformedToolCall('准备调用\n<function_calls><invoke name="readFile">', tools).detected, true);
        assert.equal(detectMalformedToolCall('```text\nTool: terminal("ls")\n```', tools).reason, 'fenced_tool_call');

        // Preserve prose / code block examples mixed with explanation.
        assert.equal(parseToolCalls('Example:\nwriteFile("x", "y")', tools).length, 0);
        assert.equal(detectMalformedToolCall('```bash\nterminal(ls -la)\n```\n普通回答完成。', tools).detected, false);
    });

    it('strips leaked tool syntax with stripLeakedToolSyntax without losing normal text', () => {
        const tools = registry();
        const raw = '我先帮你看下目录。\nreadFile(path="a.md")\n<invoke name="terminal"><parameter name="command">ls</parameter></invoke>\n总结完毕。';
        const stripped = stripLeakedToolSyntax(raw, tools);
        assert.match(stripped, /我先帮你看下目录。/);
        assert.match(stripped, /总结完毕。/);
        assert.doesNotMatch(stripped, /readFile\(path=/);
        assert.doesNotMatch(stripped, /<invoke/);
    });

    it('assembles OpenAI tool_call deltas missing index and supports respond field aliases', () => {
        const tools = registry();
        const nativeSpec = nativeToolsFromRegistry(tools);
        const acc = createNativeCallAccumulator(nativeSpec.names);

        acc.addOpenAI([{ id: 'call_1', function: { name: 'respond', arguments: '{"content":' } }]);
        acc.addOpenAI([{ id: 'call_1', function: { arguments: '"整理好了"}' } }]);
        acc.addOpenAI([{ function: { name: '', arguments: '' } }]);

        const matches = acc.toMatches(tools);
        assert.equal(matches.length, 1);
        assert.equal(matches[0].name, 'respond');
        assert.deepEqual(matches[0].parsedArgs, ['整理好了']);

        const msgAcc = createNativeCallAccumulator(nativeSpec.names);
        msgAcc.addOpenAI([{ index: 0, id: 'call_2', function: { name: 'respond', arguments: '{"reply":"收到"}' } }]);
        assert.deepEqual(msgAcc.toMatches(tools)[0].parsedArgs, ['收到']);
    });

    it('parseResponseStream strips Thought, deferred respond, and bare tool leaks while preserving fenced code and chat JSON', () => {
        const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
        const start = serverSource.indexOf('function parseStreamingArgs(');
        const end = serverSource.indexOf('// --- Agent Logic ---');
        assert.notEqual(start, -1);
        assert.ok(end > start);

        const sandbox = { normalizeRespondText };
        vm.runInNewContext(serverSource.slice(start, end), sandbox);
        const { parseResponseStream } = sandbox;
        const tools = registry();

        // Holds back Thought: and strips bare tool calls in streaming/final Agent mode.
        assert.equal(parseResponseStream('Thought: 先检查文件\n', tools, true).text, '');
        assert.equal(parseResponseStream('好呀，我先读：\nreadFile(path="a.md")', tools, true).text.trim(), '好呀，我先读：');
        assert.equal(parseResponseStream('好呀，我先读：\nreadFile(path="a.md")', tools, false).text.trim(), '好呀，我先读：');

        // Suppresses premature respond(...) when real tools appear in the same turn.
        const combined = parseResponseStream('前置说明\nTool: terminal("ls")\nTool: respond("还没跑完就总结")', tools, false);
        assert.equal(combined.text.trim(), '前置说明');
        assert.equal(combined.toolCalls.length, 1);

        // Keeps fenced Tool: inside respond(...) intact instead of cutting on the inner newline.
        const respondWithFence = 'Tool: respond("示例：\\n```\\nTool: terminal(\\"ls\\")\\n```\\n结束")';
        const parsedFence = parseResponseStream(respondWithFence, tools, false);
        assert.equal(parsedFence.toolCalls.length, 0);
        assert.match(parsedFence.text, /Tool: terminal\("ls"\)/);

        // Chat mode (toolRegistry = null) must not truncate ordinary JSON objects like {"name": "Alice"}.
        const chatJson = '下面是一个示例对象：\n{"name": "Alice"}\n说明结束。';
        assert.equal(parseResponseStream(chatJson, null, true).text, chatJson);
        assert.equal(parseResponseStream(chatJson, null, false).text, chatJson);
    });
});
