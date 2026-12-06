const { parseModelToolMarkup } = require('./modelToolMarkup');

// One catalog drives both prompt discovery and executable tool parsing.
const BUILTIN_TOOLS = [
    ['search', ['query'], 'Search the web for current information, external pages, or factual lookup. Include the key entities and relationships; quote exact names when useful. Supports space-separated multi-tag keyword queries (for covering multiple independent tags), site:host, -site:host and excluded terms. Reports match levels (direct, background, weak), missing terms, page-read status and retrieval warnings. Domain filters remain enforced, so omit them when broader coverage is intended. Refine or simplify keywords if results are incomplete. For verifying a disputed or uncertain factual claim across multiple sources, use verifyClaim. Do not search for greetings or tasks answerable from provided context. Never submit private content.', 'query'],
    ['verifyClaim', ['claim'], 'Gather multi-source evidence for a specific public factual claim when verification is requested or needed. Compare supporting and contradicting evidence, cite source URLs, distinguish snippets from full text, and explain uncertainty. No evidence is not proof of falsehood. Never submit private content.', 'claim'],
    ['browse', ['url'], 'Fetch and read webpage content.'],
    ['presentStoryGlass', ['json'], 'Present a drink story card ONLY when the user asks for one or a remix, never for ordinary emotional conversation. Compose the content yourself in the current conversation. Pass a JSON string with cocktailName, storySummary, flavorDescription, sakiComment and recipeList (ingredient strings with amounts). Optional: language (zh/en), recipeMode (night-bar/comfort-home/zero-proof), cocktailNameEn, cocktailSubtitle, featuredQuote, storyTags, tastingNotes, pairingSuggestions, glassware, garnish, servingMoment, request. Honor non-alcoholic and home-ingredient requests; zero-proof must contain no alcohol. Use draw separately only if an illustration is requested. Continue the conversation after presenting the card.', 'json'],
    ['terminal', ['command', 'timeoutSeconds'], 'Run a terminal command in the active workspace. timeoutSeconds is optional; 0 disables the timeout. Commands run non-interactively, without automatic confirmation.', 'command'],
    ['readFile', ['path', 'startLine', 'endLine'], 'Read text with line numbers and SHA256. Use narrow ranges for large files.'],
    ['planFileRead', ['path', 'chunkLines'], 'Plan reading a large file in chunks.'],
    ['readFileChunk', ['path', 'chunkIndex', 'chunkLines'], 'Read a planned file chunk.'],
    ['writeFile', ['path', 'content', 'expectedHash'], 'Create or overwrite a text file. Pass the latest SHA256 when overwriting.', 'content'],
    ['createWordDocument', ['path', 'spec', 'expectedHash'], 'Create a native .docx document from JSON. spec supports title and blocks of paragraph, heading, and table items.', 'spec'],
    ['createSpreadsheet', ['path', 'spec', 'expectedHash'], 'Create a native .xlsx workbook from JSON. spec supports sheets with name, headers, and rows.', 'spec'],
    ['readSpreadsheet', ['path'], 'Read workbook sheet names, dimensions, headers, and a small row preview as structured JSON.'],
    ['editFile', ['path', 'startLine', 'endLine', 'content', 'expectedHash'], 'Replace inclusive 1-based lines. expectedHash from the latest readFile is required.', 'content'],
    ['replaceInFile', ['path', 'oldText', 'newText', 'expectedHash', 'occurrence'], 'Replace exact text. expectedHash is required; occurrence disambiguates repeated matches.'],
    ['replaceBlocks', ['path', 'blocks', 'expectedHash'], 'Apply unique SEARCH/REPLACE blocks. Preferred for code edits. expectedHash is required.', 'blocks'],
    ['deleteFile', ['path', 'expectedHash'], 'Move a regular text file to Trash with its latest SHA256 from readFile. Never use for directories; use deleteDirectory for folders.'],
    ['deleteDirectory', ['path'], 'Move a directory and all its contents to Trash, after explicit path approval. Inspect with listDir first. Never use deleteFile for folders. Filesystem roots and protected directories cannot be deleted.'],
    ['listDir', ['path', 'limit', 'offset', 'includeIgnored'], 'List directory entries with pagination.'],
    ['getRepoMap', ['path'], 'Scan code structures in a repository.'],
    ['createProjectFolder', ['name'], 'Create a project folder under the active workspace.'],
    ['ensureDir', ['path'], 'Create a directory under the active workspace.'],
    ['diagram', ['mermaidCode'], 'Render Mermaid source without Markdown fences.', 'mermaidCode'],
    ['updateTodo', ['json'], 'For complex multi-step work only. Pass a JSON object with title and items; each item has id, text, status (pending, in_progress, completed).', 'json'],
    ['respond', ['text'], 'Finish with a reply in the user\'s language. Report unfinished work and verification accurately.', 'text'],
    ['draw', ['prompt', 'width', 'height'], 'Generate an image only when the user requests image creation.', 'prompt', 'drawing'],
    ['generateVideo', ['prompt', 'duration', 'aspectRatio', 'resolution'], 'Generate a video clip only when the user explicitly requests video creation. Optional duration (seconds), aspectRatio (e.g. 16:9, 9:16), and resolution (e.g. 720p, 1080p).', 'prompt', 'video'],
    ['composeMusic', ['prompt', 'bars'], 'Create instrumental MIDI only when the user requests music.', 'prompt', 'music'],
    ['manage_hosted_tasks', ['action', 'jsonConfigOrId'], 'Manage scheduled tasks: list, add, delete. For add pass JSON with task, scheduleType (once/daily/weekly/monthly), time, desc. For delete pass the task ID.'],
    ['listSkills', [], 'List installed enabled skills.'],
    ['searchSkills', ['query'], 'Find relevant installed skills.', 'query'],
    ['searchOpenHubSkills', ['query'], 'Search remote OpenHub skills.', 'query'],
    ['inspectOpenHubSkill', ['slug'], 'Inspect a remote skill before installing.'],
    ['readSkill', ['name'], 'Read a skill by display name, key, slug, or title fragment.'],
    ['installSkill', ['sourceType', 'sourceOrName', 'content'], 'Install a skill from openhub, git, local, or manual. Manual uses a name and content.'],
    ['listPlugins', [], 'List installed plugins with their status, bundled skills and MCP capabilities.'],
    ['getPluginDetails', ['pluginId'], 'Get detailed information about an installed plugin.'],
    ['listMemories', [], 'List durable memories.', undefined, 'memory'],
    ['searchMemories', ['query'], 'Search durable memories.', 'query', 'memory'],
    ['readMemory', ['filename'], 'Read a complete memory.', undefined, 'memory'],
    ['saveMemory', ['name', 'content'], 'Save durable user preferences or project constraints.', 'content', 'memory'],
];

function createToolRegistry({ drawingEnabled = false, videoEnabled = false, musicEnabled = true, memoryEnabled = false, mcpTools = [] } = {}) {
    const enabled = { drawing: drawingEnabled, video: videoEnabled, music: musicEnabled, memory: memoryEnabled };
    const registry = new Map();
    for (const [name, params, description, bodyParam, feature] of BUILTIN_TOOLS) {
        if (feature && !enabled[feature]) continue;
        registry.set(name.toLowerCase(), { name, params, description, bodyParam });
    }
    registry.set('todo', { ...registry.get('updatetodo'), name: 'updateTodo', alias: true });
    for (const tool of mcpTools) {
        const name = `mcp_${tool.serverName}_${tool.name}`;
        const key = name.toLowerCase();
        if (registry.has(key)) throw new Error(`Ambiguous tool name: ${name}`);
        registry.set(key, {
            name, params: Object.keys(tool.inputSchema?.properties || {}),
            description: tool.description || '', bodyParam: '$json',
            mcp: { serverName: tool.serverName, toolName: tool.name, schema: tool.inputSchema || {}, annotations: tool.annotations || {} },
        });
    }
    return registry;
}

function renderToolCatalog(registry) {
    return [...registry.values()].filter(tool => !tool.alias).map(tool => {
        const schema = tool.mcp ? ` Pass one JSON object matching this schema: ${JSON.stringify(tool.mcp.schema)}` : '';
        return `- ${tool.name}(${tool.params.join(', ')}): ${tool.description}${schema}`;
    }).join('\n');
}

const ESCAPED_WINDOWS_OR_UNC_PATH_RE = /^(?:[a-zA-Z]:\\|\\\\)/;
const REAL_FENCED_BLOCK_RE = /(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\1[ \t]*(?=\n|$)/g;
const INLINE_CODE_SPAN_RE = /(?<!`)(`{1,2})(?!`)([^`\n]+?)\1(?!`)/g;
const WINDOWS_OR_UNC_PATH_RE = /(?:[A-Za-z]:\\|\\\\)(?:(?!(?:\\r)?\\n(?=$|[\s"'`<>()[\]\u4e00-\u9fff#*]))[^\s"'`<>()[\]])*/g;
const ESCAPED_BLOCK_RE = /(?:^|[^\\])(?:\\r)?\\n[ \t]*(?:#{1,6}[ \t]|[-*+][ \t]|\d+\.[ \t]|>[ \t]|```|~~~|\|[^|\n]+\|)/;
const ESCAPED_PARAGRAPH_RE = /(?:^|[^\\])(?:\\r)?\\n(?:\\r)?\\n/;
const ESCAPED_EDGE_RE = /^(?:\[expression:[^\]]+\])?(?:\\r)?\\n|(?:^|[^\\])(?:\\r)?\\n(?:\[expression:[^\]]+\])?$/;
const UNESCAPED_NEWLINE_TOKEN_RE = /(\\*)(?:\\r)?\\n/g;

function countUnescapedNewlines(text) {
    let count = 0;
    for (const match of text.matchAll(UNESCAPED_NEWLINE_TOKEN_RE)) {
        if ((match[1] || '').length % 2 === 0) count += 1;
    }
    return count;
}

// Recover respond(...) payloads when models/proxies double-escape newlines inside tool JSON or string args.
function normalizeRespondText(content) {
    if (typeof content !== 'string' || !content.includes('\\n')) return content;
    const placeholders = [];
    const stash = (match) => {
        const token = `\u0000MD_KEEP_${placeholders.length}\u0000`;
        placeholders.push(match);
        return token;
    };
    const masked = content
        .replace(REAL_FENCED_BLOCK_RE, stash)
        .replace(INLINE_CODE_SPAN_RE, stash)
        .replace(WINDOWS_OR_UNC_PATH_RE, stash);

    const trimmed = content.trim();
    const shouldUnescape =
        ESCAPED_PARAGRAPH_RE.test(masked) ||
        ESCAPED_BLOCK_RE.test(masked) ||
        ESCAPED_EDGE_RE.test(trimmed) ||
        (!content.includes('\n') && countUnescapedNewlines(masked) >= 1);

    if (!shouldUnescape) return content;

    const unescaped = masked.replace(UNESCAPED_NEWLINE_TOKEN_RE, (match, slashes) => (
        slashes.length % 2 === 0 ? `${slashes}\n` : match
    ));
    return unescaped.replace(/\u0000MD_KEEP_(\d+)\u0000/g, (_, idx) => placeholders[Number(idx)]);
}

function decodeArgument(raw) {
    const text = raw.trim();
    if (text.startsWith('"') && text.endsWith('"')) {
        try { return JSON.parse(text); } catch { /* Accept single quotes or legacy unescaped strings below. */ }
    }
    if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
        const quote = text[0];
        const inner = text.slice(1, -1);
        if (ESCAPED_WINDOWS_OR_UNC_PATH_RE.test(inner)) {
            return inner.replace(/\\([\\"'])/g, (match, char) => char === quote || char === '\\' ? char : match);
        }
        return inner.replace(/\\(n|r|t|\\|"|')/g, (match, char) => {
            if (char === 'n') return '\n';
            if (char === 'r') return '\r';
            if (char === 't') return '\t';
            if (char === '\\') return '\\';
            if (char === quote || char === '"' || char === "'") return char;
            return match;
        });
    }
    return text;
}

// Delimit only at the top level: JSON objects/arrays and quoted commas stay intact.
function splitArguments(raw, decode = true) {
    if (!raw.trim()) return [];
    const args = [];
    let start = 0, quote = '', escaped = false;
    const stack = [];
    for (let i = 0; i < raw.length; i++) {
        const char = raw[i];
        if (quote) {
            if (escaped) { escaped = false; continue; }
            if (char === '\\') { escaped = true; continue; }
            if (char === quote) quote = '';
        } else if (char === '"' || char === "'") quote = char;
        else if ('[{('.includes(char)) stack.push(char);
        else if (']})'.includes(char)) {
            const expected = { ']': '[', '}': '{', ')': '(' }[char];
            if (stack.pop() !== expected) throw new Error('Unbalanced tool arguments.');
        } else if (char === ',' && stack.length === 0) {
            args.push(decode ? decodeArgument(raw.slice(start, i)) : raw.slice(start, i).trim());
            start = i + 1;
        }
    }
    if (quote || stack.length) throw new Error('Incomplete tool arguments.');
    args.push(decode ? decodeArgument(raw.slice(start)) : raw.slice(start).trim());
    return args;
}

function hasUnclosedInlineQuote(prefix = '') {
    let inDouble = false;
    let inChineseDouble = false;
    let escaped = false;
    for (const ch of String(prefix || '')) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '"') inDouble = !inDouble;
        else if (ch === '“') inChineseDouble = true;
        else if (ch === '”') inChineseDouble = false;
    }
    return inDouble || inChineseDouble;
}
function parseTagAttributes(raw = '') {
    const attrs = Object.create(null);
    for (const attr of String(raw || '').matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
        attrs[attr[1]] = attr[2] ?? attr[3] ?? attr[4];
    }
    return attrs;
}

const DSML_PARAM_RE = /<\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*parameter\b([^>]*)>([\s\S]*?)<\/\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*parameter\s*>/gi;
const DSML_PARAM_OPEN_RE = /<\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*parameter\b/i;
const XML_PARAM_RE = /<parameter\b([^>]*)>([\s\S]*?)<\/parameter\s*>/gi;
const XML_PARAM_OPEN_RE = /<parameter\b/i;
const ARG_VALUE_PARAM_RE = /([\w-]+)\s*[:=]\s*<arg_value>([\s\S]*?)<\/arg_value>/gi;
const OPTIONAL_TOOL_PARAMS = new Set(['startLine', 'endLine', 'chunkLines', 'timeoutSeconds', 'limit', 'offset', 'includeIgnored', 'expectedHash', 'occurrence', 'width', 'height', 'bars', 'duration', 'aspectRatio', 'resolution']);

function parseDsmlParameterBody(body, tool, { xml = false } = {}) {
    const values = Object.create(null);
    const paramRe = new RegExp(xml ? XML_PARAM_RE.source : DSML_PARAM_RE.source, 'gi');
    let paramMatch;
    let count = 0;
    let lastEnd = 0;
    while ((paramMatch = paramRe.exec(body))) {
        lastEnd = paramRe.lastIndex;
        const pAttrs = parseTagAttributes(paramMatch[1]);
        const pName = String(pAttrs.name || '').trim();
        if (!pName) continue;
        let val = paramMatch[2];
        if (tool.mcp && pAttrs.string === 'false') {
            try { val = JSON.parse(val); } catch { /* Keep raw string for parseMcpArguments. */ }
        }
        values[pName] = val;
        count += 1;
    }
    const hasUnclosedParam = (xml ? XML_PARAM_OPEN_RE : DSML_PARAM_OPEN_RE).test(body.slice(lastEnd));
    const parsedArgs = tool.mcp
        ? [JSON.stringify(values)]
        : tool.params.map(param => (Object.hasOwn(values, param) ? String(values[param]) : ''));
    const missingRequired = !tool.mcp && tool.params
        .filter(param => !OPTIONAL_TOOL_PARAMS.has(param))
        .some(param => !Object.hasOwn(values, param) || !String(values[param] ?? '').trim());
    return { parsedArgs, count, lastEnd, hasUnclosedParam, missingRequired };
}

function parseDsmlCalls(text, registry, ignoredRanges, callRanges) {
    if (!/DSML|<invoke\b/i.test(text)) return [];
    const results = [];
    let match;

    if (/DSML/i.test(text)) {
        const invokeRe = /<\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*invoke\b([^>]*)>([\s\S]*?)<\/\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*invoke\s*>/gi;
        while ((match = invokeRe.exec(text))) {
            const start = match.index;
            const end = invokeRe.lastIndex;
            if (ignoredRanges.some(([from, to]) => start >= from && start < to)) continue;
            if (callRanges.some(([from, to]) => start >= from && end <= to)) continue;
            const attrs = parseTagAttributes(match[1]);
            const tool = registry.get(String(attrs.name || '').toLowerCase());
            if (!tool) continue;

            const body = match[2] || '';
            const { parsedArgs } = parseDsmlParameterBody(body, tool);
            callRanges.push([start, end]);
            results.push({ name: tool.name, rawArgs: body, parsedArgs, start, end, source: 'dsml' });
        }

        // Recover hybrid paren + DSML parameter calls (e.g. `terminal(<｜DSML｜parameter ...>...</｜DSML｜parameter>`)
        // even when the closing `)` was omitted or replaced by `</｜DSML｜invoke>`.
        const hybridStartRe = /(?:^|\n)[ \t]*(?:(?:Tool|工具)[:：][ \t]*)?([\w.:-]+)\s*\(\s*(?=<\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*parameter\b)/gi;
        while ((match = hybridStartRe.exec(text))) {
            const prefixNewline = match[0].startsWith('\n') ? 1 : 0;
            const start = match.index + prefixNewline;
            if (ignoredRanges.some(([from, to]) => start >= from && start < to)) continue;
            if (callRanges.some(([from, to]) => start >= from && start < to)) continue;
            const tool = registry.get(String(match[1] || '').toLowerCase());
            if (!tool) continue;

            let cursor = hybridStartRe.lastIndex;
            const bodyStart = cursor;
            const paramPrefixRe = /^[\s,]*(<\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*parameter\b[^>]*>[\s\S]*?<\/\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*parameter\s*>)/i;
            let paramCount = 0;
            while (cursor < text.length) {
                const pMatch = paramPrefixRe.exec(text.slice(cursor));
                if (!pMatch) break;
                cursor += pMatch[0].length;
                paramCount += 1;
            }
            if (paramCount === 0) continue;
            const body = text.slice(bodyStart, cursor);
            // Do not execute if another parameter started right after and was truncated mid-stream.
            const trailing = text.slice(cursor);
            if (/^[\s,]*<\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*parameter\b/i.test(trailing)) continue;
            const closeTail = /^[\s,]*(?:\)|<\/\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*(?:invoke|function_calls|tool_calls|calls)\s*>)+/i.exec(trailing);
            const end = cursor + (closeTail ? closeTail[0].length : 0);
            const { parsedArgs, missingRequired } = parseDsmlParameterBody(body, tool);
            if (missingRequired) continue;
            callRanges.push([start, end]);
            results.push({ name: tool.name, rawArgs: body, parsedArgs, start, end, source: 'dsml' });
        }

        // Recover an unclosed trailing `<｜DSML｜invoke name="...">` only when every parameter is complete.
        const openInvokeRe = /<\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*invoke\b([^>]*)>/gi;
        while ((match = openInvokeRe.exec(text))) {
            const start = match.index;
            if (ignoredRanges.some(([from, to]) => start >= from && start < to)) continue;
            if (callRanges.some(([from, to]) => start >= from && start < to)) continue;
            const attrs = parseTagAttributes(match[1]);
            const tool = registry.get(String(attrs.name || '').toLowerCase());
            if (!tool) continue;
            const body = text.slice(openInvokeRe.lastIndex);
            if (/<\/\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*invoke\s*>/i.test(body)) continue;
            const { parsedArgs, count, hasUnclosedParam, missingRequired } = parseDsmlParameterBody(body, tool);
            if ((tool.params.length > 0 && count === 0) || hasUnclosedParam || missingRequired) continue;
            const end = text.length;
            callRanges.push([start, end]);
            results.push({ name: tool.name, rawArgs: body, parsedArgs, start, end, source: 'dsml' });
        }
    }

    // Plain XML `<invoke name="..."><parameter name="...">...</parameter></invoke>` without DSML prefix.
    const plainInvokeRe = /<invoke\b([^>]*)>([\s\S]*?)<\/invoke\s*>/gi;
    while ((match = plainInvokeRe.exec(text))) {
        const start = match.index;
        const end = plainInvokeRe.lastIndex;
        if (ignoredRanges.some(([from, to]) => start >= from && start < to)) continue;
        if (callRanges.some(([from, to]) => start >= from && end <= to)) continue;
        const attrs = parseTagAttributes(match[1]);
        const tool = registry.get(String(attrs.name || '').toLowerCase());
        if (!tool) continue;
        const body = match[2] || '';
        const { parsedArgs, count } = parseDsmlParameterBody(body, tool, { xml: true });
        if (tool.params.length > 0 && count === 0 && !attrs[tool.params[0]]) continue;
        const fallbackArgs = count > 0
            ? parsedArgs
            : tool.params.map(param => attrs[param] ?? (param === tool.bodyParam ? body : ''));
        callRanges.push([start, end]);
        results.push({ name: tool.name, rawArgs: body, parsedArgs: fallbackArgs, start, end, source: 'xml-invoke' });
    }

    return results;
}

function parseDeepSeekTokenCalls(text, registry, ignoredRanges, callRanges) {
    if (!/<\s*(?:\||｜)\s*tool(?:▁|_|\s)*call(?:▁|_|\s)*begin/i.test(text)) return [];
    const callRe = /<\s*(?:\||｜)\s*tool(?:▁|_|\s)*call(?:▁|_|\s)*begin\s*(?:\||｜)\s*>([\s\S]*?)<\s*(?:\||｜)\s*tool(?:▁|_|\s)*call(?:▁|_|\s)*end\s*(?:\||｜)\s*>/gi;
    const results = [];
    let match;
    while ((match = callRe.exec(text))) {
        const start = match.index;
        const end = callRe.lastIndex;
        if (ignoredRanges.some(([from, to]) => start >= from && start < to)) continue;
        if (callRanges.some(([from, to]) => start >= from && end <= to)) continue;
        const inner = String(match[1] || '').trim();
        const header = /^(?:function\s*<\s*(?:\||｜)\s*tool(?:▁|_|\s)*sep\s*(?:\||｜)\s*>)?\s*([\w.:-]+)\s*(?:<\s*(?:\||｜)\s*tool(?:▁|_|\s)*sep\s*(?:\||｜)\s*>)?\s*([\s\S]*)$/i.exec(inner);
        if (!header) continue;
        const tool = registry.get(String(header[1] || '').toLowerCase());
        if (!tool) continue;
        let payload = String(header[2] || '').trim();
        const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(payload);
        if (fenced) payload = fenced[1].trim();
        callRanges.push([start, end]);
        try {
            const obj = payload ? JSON.parse(payload) : {};
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
                throw new Error('Tool arguments must be a JSON object.');
            }
            const parsedArgs = tool.mcp
                ? [JSON.stringify(obj)]
                : tool.params.map(param => {
                    const value = obj[param];
                    return value === undefined || value === null ? '' : (typeof value === 'string' ? value : JSON.stringify(value));
                });
            results.push({ name: tool.name, rawArgs: JSON.stringify(obj), parsedArgs, start, end, source: 'deepseek-token' });
        } catch (error) {
            results.push({ name: tool.name, rawArgs: payload, parsedArgs: [], error: `Invalid tool arguments: ${error.message}`, start, end, source: 'deepseek-token' });
        }
    }
    return results;
}

function parseToolCalls(response, registry) {
    // A quoted example in prose, reasoning, or a Markdown code block is not an action.
    const text = String(response || '');
    const calls = [];
    const callRanges = [];
    const ignoredRanges = [];
    const startPattern = /(?:(?:Tool|工具)[*_`]*[:：][*_`]*\s*([\w.:-]+)\s*\(|^\s*([\w.:-]+)\s*\(|<([\w.:-]+)(?:\s+([^>]*))?>)|(^[ \t]*(?:`{3,}|~{3,})[^\n]*)/gmi;
    let match;
    while ((match = startPattern.exec(text))) {
        if (match[5]) {
            const fence = match[5].trim().match(/^(?:`+|~+)/)[0];
            const closing = new RegExp(`^[ \\t]*${fence[0]}{${fence.length},}[ \\t]*\\r?$`, 'gm');
            closing.lastIndex = startPattern.lastIndex;
            const end = closing.exec(text);
            startPattern.lastIndex = end ? closing.lastIndex : text.length;
            ignoredRanges.push([match.index, startPattern.lastIndex]);
            continue;
        }
        if (match[3]?.toLowerCase() === 'think') {
            const end = text.toLowerCase().indexOf('</think>', startPattern.lastIndex);
            startPattern.lastIndex = end < 0 ? text.length : end + '</think>'.length;
            ignoredRanges.push([match.index, startPattern.lastIndex]);
            continue;
        }
        const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
        const prefixStart = Math.max(lineStart, calls.length ? calls[calls.length - 1].end : 0);
        const linePrefix = text.slice(prefixStart, match.index);
        const isMarkdownToolPrefix = Boolean(match[1]) && /^[ \t]*(?:(?:[-*+]|\d+\.)[ \t]+)?[*_`]*$/.test(linePrefix);
        const isUnquotedXmlTag = Boolean(match[3]) && !hasUnclosedInlineQuote(linePrefix);
        if (linePrefix.trim() && !isMarkdownToolPrefix && !isUnquotedXmlTag) continue;
        let name = match[1] || match[2], rawArgs = '', parsedArgs;
        if (name) {
            let depth = 1, quote = '', escaped = false, end = startPattern.lastIndex;
            for (; end < text.length; end++) {
                const char = text[end];
                if (quote) {
                    if (escaped) { escaped = false; continue; }
                    if (char === '\\') { escaped = true; continue; }
                    if (char === quote) quote = '';
                } else if (char === '"' || char === "'") quote = char;
                else if (char === '(') depth++;
                else if (char === ')' && --depth === 0) break;
            }
            if (depth) continue;
            if (match[2] && (text.slice(0, match.index).trim() || text.slice(end + 1).trim())) continue;
            rawArgs = text.slice(startPattern.lastIndex, end);
            startPattern.lastIndex = end + 1;
        } else {
            const tag = match[3];
            const endTag = `</${tag}>`;
            const end = text.indexOf(endTag, startPattern.lastIndex);
            if (end < 0) continue;
            const attrs = Object.create(null);
            for (const attr of (match[4] || '').matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
                attrs[attr[1]] = attr[2] ?? attr[3] ?? attr[4];
            }
            name = /^(?:tool_call|call)$/i.test(tag) ? attrs.name : tag.replace(/^call:/i, '');
            const body = text.slice(startPattern.lastIndex, end);
            startPattern.lastIndex = end + endTag.length;
            const trimmedBody = body.trim();
            if (!name && /^tool_?call$/i.test(tag) && trimmedBody.startsWith('{')) {
                try {
                    const obj = JSON.parse(trimmedBody);
                    const candidateName = obj?.name || obj?.function?.name || obj?.tool;
                    const candidateTool = registry.get(String(candidateName || '').toLowerCase());
                    if (candidateTool) {
                        const rawObjArgs = obj.arguments ?? obj.parameters ?? obj.input ?? obj.args ?? obj.function?.arguments ?? {};
                        const argObj = typeof rawObjArgs === 'string' ? JSON.parse(rawObjArgs) : rawObjArgs;
                        if (!argObj || typeof argObj !== 'object' || Array.isArray(argObj)) {
                            throw new Error('Tool arguments must be a JSON object.');
                        }
                        name = candidateTool.name;
                        rawArgs = JSON.stringify(argObj);
                        parsedArgs = candidateTool.mcp
                            ? [JSON.stringify(argObj)]
                            : candidateTool.params.map(param => {
                                const value = param === 'text' && candidateTool.name === 'respond'
                                    ? (argObj.text ?? argObj.content ?? argObj.message ?? argObj.reply ?? argObj.response ?? argObj.answer)
                                    : argObj[param];
                                return value === undefined || value === null ? '' : (typeof value === 'string' ? value : JSON.stringify(value));
                            });
                    }
                } catch {
                    // Leave unparsed so malformed tool markup recovery can catch it cleanly.
                }
            } else if (!name && /^tool_?call$/i.test(tag)) {
                const bodyCall = /^\s*([\w.:-]+)\s*\(([\s\S]*)\)\s*$/.exec(trimmedBody);
                if (bodyCall) {
                    const candidateTool = registry.get(String(bodyCall[1] || '').toLowerCase());
                    if (candidateTool && candidateTool.name !== 'search') {
                        const inner = bodyCall[2];
                        if (/<arg_value>/i.test(inner)) {
                            const values = Object.create(null);
                            for (const m of inner.matchAll(ARG_VALUE_PARAM_RE)) {
                                values[m[1]] = m[2];
                            }
                            if (Object.keys(values).length > 0) {
                                name = candidateTool.name;
                                rawArgs = inner;
                                parsedArgs = candidateTool.mcp
                                    ? [JSON.stringify(values)]
                                    : candidateTool.params.map(param => (Object.hasOwn(values, param) ? String(values[param]) : ''));
                            }
                        } else {
                            name = candidateTool.name;
                            rawArgs = inner;
                        }
                    }
                }
            }
            const tool = registry.get(String(name || '').toLowerCase());
            if (!tool) continue;
            if (!parsedArgs && rawArgs === '') {
                parsedArgs = tool.mcp && trimmedBody ? [trimmedBody] : tool.params.map(param => attrs[param] ?? (param === tool.bodyParam ? body : ''));
            }
        }
        const tool = registry.get(String(name || '').toLowerCase());
        if (!tool) continue;
        if (!parsedArgs && DSML_PARAM_OPEN_RE.test(rawArgs)) {
            const dsmlParsed = parseDsmlParameterBody(rawArgs, tool);
            if (dsmlParsed.count > 0 && !dsmlParsed.hasUnclosedParam && !dsmlParsed.missingRequired) {
                parsedArgs = dsmlParsed.parsedArgs;
            }
        }
        callRanges.push([match.index, startPattern.lastIndex]);
        try {
            const args = parsedArgs || splitArguments(rawArgs);
            const rawTokens = parsedArgs ? [] : splitArguments(rawArgs, false);
            const namedArgs = rawTokens.length > 0 && rawTokens.every(arg => /^[\w-]+\s*[:=]/.test(arg));
            let resolvedArgs = args;
            if (namedArgs && !tool.mcp && !(args.length === 1 && args[0].trim().startsWith('{'))) {
                const values = Object.create(null);
                for (const arg of rawTokens) {
                    const separator = arg.search(/[:=]/);
                    const key = arg.slice(0, separator).trim();
                    const target = tool.name === 'respond' && ['content', 'message', 'reply', 'response', 'answer'].includes(key) && !tool.params.includes(key)
                        ? 'text'
                        : key;
                    if (!tool.params.includes(target) || Object.hasOwn(values, target)) {
                        throw new Error(`Unknown or repeated argument: ${key}`);
                    }
                    values[target] = decodeArgument(arg.slice(separator + 1));
                }
                resolvedArgs = tool.params.map(param => values[param] ?? '');
            }
            calls.push({ name: tool.name, rawArgs, parsedArgs: resolvedArgs, start: match.index, end: startPattern.lastIndex });
        } catch (error) {
            calls.push({ name: tool.name, rawArgs, parsedArgs: [], error: error.message, start: match.index, end: startPattern.lastIndex });
        }
    }
    for (const dsmlCall of parseDsmlCalls(text, registry, ignoredRanges, callRanges)) {
        calls.push(dsmlCall);
    }
    for (const dsTokenCall of parseDeepSeekTokenCalls(text, registry, ignoredRanges, callRanges)) {
        calls.push(dsTokenCall);
    }
    if (!registry.has('search')) return calls.sort((a, b) => a.end - b.end);
    const taggedSearches = parseModelToolMarkup(text).searches;
    const queries = new Set(calls.filter(call => call.name === 'search').map(call => call.parsedArgs[0]));
    for (const { query, start, end } of taggedSearches) {
        if (callRanges.some(([from, to]) => start >= from && end <= to)) continue;
        if (!queries.has(query)) calls.push({ name: 'search', rawArgs: query, parsedArgs: [query], start, end });
        queries.add(query);
    }
    return calls.sort((a, b) => a.end - b.end);
}

// Format executed text-mode tool calls canonically so raw DSML/XML tags never pollute
// assistant conversation history and teach the model broken hybrid syntax on later steps.
function formatToolCallForHistory(match, toolDefinition) {
    const toolName = String(match?.name || toolDefinition?.name || 'unknown');
    if (match?.error) {
        const sanitized = String(match.rawArgs || '')
            .replace(/<\/?\s*(?:\||｜|\s)*DSML[^>]*>/gi, '')
            .replace(/<\s*(?:\||｜)\s*tool(?:▁|_|\s)*[^>]*>/gi, '')
            .replace(/<\/?(?:tool_?call|function_calls?|invoke|call(?::[\w.:-]+)?|parameter|arg_value)\b[^>]*>/gi, '')
            .trim()
            .slice(0, 600);
        return `Tool: ${toolName}(${sanitized})`;
    }
    const parsedArgs = Array.isArray(match?.parsedArgs) ? match.parsedArgs : [];
    if (toolDefinition?.mcp) {
        return `Tool: ${toolName}(${parsedArgs[0] || '{}'})`;
    }
    let lastNonEmpty = parsedArgs.length - 1;
    while (lastNonEmpty >= 0 && String(parsedArgs[lastNonEmpty] ?? '') === '') {
        lastNonEmpty -= 1;
    }
    const serialized = parsedArgs
        .slice(0, lastNonEmpty + 1)
        .map(arg => JSON.stringify(String(arg ?? '')))
        .join(', ');
    return `Tool: ${toolName}(${serialized})`;
}

function stripParsedToolCalls(text, calls = []) {
    const source = String(text || '');
    const ranges = (Array.isArray(calls) ? calls : [])
        .filter(call => Number.isInteger(call?.start) && Number.isInteger(call?.end) && call.end > call.start)
        .sort((a, b) => a.start - b.start);
    if (ranges.length === 0) return source;
    let out = '';
    let cursor = 0;
    for (const { start, end } of ranges) {
        if (start > cursor) out += source.slice(cursor, start);
        if (end > cursor) cursor = end;
    }
    if (cursor < source.length) out += source.slice(cursor);
    return out;
}

function stripProtectedSpans(text = '') {
    let source = String(text || '');
    // Strip <think>...</think> (including unclosed trailing <think>).
    source = source.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '\n');
    // Strip fenced code blocks and inline code spans so prose examples are never flagged.
    source = source.replace(REAL_FENCED_BLOCK_RE, '\n');
    source = source.replace(/(?:^|\n)[ \t]*(?:`{3,}|~{3,})[^\n]*[\s\S]*$/g, '\n');
    source = source.replace(INLINE_CODE_SPAN_RE, ' ');
    return source;
}

function detectStandaloneJsonToolCall(text, registry) {
    const trimmed = String(text || '').trim();
    if (!trimmed.includes('{')) return null;
    for (let i = 0; i < trimmed.length; i++) {
        if (trimmed[i] !== '{') continue;
        // Only inspect `{` at the start of a line to avoid scanning large JSON prose payloads.
        if (i > 0 && trimmed[i - 1] !== '\n') continue;
        let depth = 0, quoted = false, escaped = false;
        let j = i;
        for (; j < trimmed.length; j++) {
            const ch = trimmed[j];
            if (quoted) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === '"') quoted = false;
            } else if (ch === '"') quoted = true;
            else if (ch === '{') depth += 1;
            else if (ch === '}' && --depth === 0) break;
        }
        if (depth === 0) {
            try {
                const obj = JSON.parse(trimmed.slice(i, j + 1));
                const rawName = obj?.name || obj?.tool || obj?.function?.name;
                const hasArgsField = Object.hasOwn(obj || {}, 'arguments')
                    || Object.hasOwn(obj || {}, 'parameters')
                    || Object.hasOwn(obj || {}, 'args')
                    || Object.hasOwn(obj || {}, 'input')
                    || Object.hasOwn(obj?.function || {}, 'arguments');
                const tool = rawName ? registry.get(String(rawName).toLowerCase()) : null;
                if (tool && hasArgsField) {
                    return { detected: true, toolName: tool.name, reason: 'raw_json_tool_call' };
                }
            } catch {
                // Ignore non-JSON braces.
            }
        } else {
            const partialName = /"(?:name|tool)"\s*:\s*"([\w.:-]+)"/i.exec(trimmed.slice(i))?.[1];
            const tool = partialName ? registry.get(partialName.toLowerCase()) : null;
            if (tool && /"(?:arguments|parameters|args|input)"\s*:/i.test(trimmed.slice(i))) {
                return { detected: true, toolName: tool.name, reason: 'truncated_json_tool_call' };
            }
        }
    }
    return null;
}

// Detect leaked, truncated, or malformed tool-call attempts that parseToolCalls could not execute,
// so the agent loop can recover cleanly instead of dumping raw tool syntax as the final answer.
function detectMalformedToolCall(response, registry) {
    if (!registry || typeof registry.get !== 'function') {
        return { detected: false, toolName: '', reason: '' };
    }
    const rawWithoutThink = String(response || '').replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
    const stripped = stripProtectedSpans(response);
    const trimmed = stripped.trim();

    if (/<\s*\/?\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*(?:function_calls|tool_calls?|calls?|invoke|parameter|result|outputs?)\b/i.test(stripped)) {
        const invokeName = /DSML(?:\||｜|\s)*invoke\b[^>]*\bname\s*=\s*["']?([\w.:-]+)["']?/i.exec(stripped)?.[1]
            || /(?:^|\n)[ \t]*(?:(?:Tool|工具)[:：][ \t]*)?([\w.:-]+)\s*\(\s*<\s*(?:\||｜|\s)*DSML/i.exec(stripped)?.[1]
            || '';
        return { detected: true, toolName: invokeName, reason: 'malformed_dsml' };
    }

    if (/<\s*(?:\||｜)\s*tool(?:▁|_|\s)*(?:calls?(?:▁|_|\s)*(?:begin|end)|outputs?(?:▁|_|\s)*(?:begin|end)|sep)\s*(?:\||｜)\s*>/i.test(stripped)) {
        const tokenName = /tool(?:▁|_|\s)*call(?:▁|_|\s)*begin\s*(?:\||｜)\s*>(?:function\s*<\s*(?:\||｜)\s*tool(?:▁|_|\s)*sep\s*(?:\||｜)\s*>)?\s*([\w.:-]+)/i.exec(stripped)?.[1] || '';
        return { detected: true, toolName: tokenName, reason: 'malformed_deepseek_tool_markup' };
    }

    if (/<\/?(?:tool_?call|function_calls?|tool_use|tool_code|arg_value)\b[^>]*>/i.test(stripped)
        || /<\/?(?:invoke|call(?::[\w.:-]+)?)\b[^>]*>/i.test(stripped) && (/<parameter\b/i.test(stripped) || /\bname\s*=|<call:/i.test(stripped))
        || /<parameter\b[^>]*\bname\s*=/i.test(stripped)) {
        const jsonName = /<(?:tool_?call|function_calls?|invoke|call)\b[^>]*>[\s\S]*?"name"\s*:\s*"([\w.:-]+)"/i.exec(stripped)?.[1]
            || /<(?:tool_?call|invoke|call)\b[^>]*\bname\s*=\s*["']?([\w.:-]+)["']?/i.exec(stripped)?.[1]
            || /<call:([\w.:-]+)/i.exec(stripped)?.[1]
            || /<tool_?call\b[^>]*>\s*([\w.:-]+)\s*\(/i.exec(stripped)?.[1]
            || '';
        return { detected: true, toolName: jsonName, reason: 'malformed_tool_markup' };
    }

    const jsonTool = detectStandaloneJsonToolCall(stripped, registry);
    if (jsonTool) return jsonTool;

    // Check explicit `(?:Tool|工具): registeredName` anywhere outside quotes/code blocks,
    // including markdown bullets/bold (`**Tool:**`, `- Tool:`) and no-paren `Tool: listSkills`.
    const explicitToolRe = /(?:^|[\n\s*`>-])(?:Tool|工具)[:：][ \t]*[*_`]*([\w.:-]+)(?:[ \t]*(\()|[ \t]*(?:\n|$|[*_`]))/gi;
    let explicitMatch;
    while ((explicitMatch = explicitToolRe.exec(stripped))) {
        const tool = registry.get(String(explicitMatch[1] || '').toLowerCase());
        if (!tool) continue;
        const lineStart = stripped.lastIndexOf('\n', explicitMatch.index) + 1;
        const before = stripped.slice(lineStart, explicitMatch.index);
        if (hasUnclosedInlineQuote(before)) continue;
        if (!explicitMatch[2]) {
            return { detected: true, toolName: tool.name, reason: 'malformed_tool_call' };
        }
        let depth = 1, quote = '', escaped = false, pos = explicitToolRe.lastIndex;
        for (; pos < stripped.length; pos++) {
            const ch = stripped[pos];
            if (quote) {
                if (escaped) { escaped = false; continue; }
                if (ch === '\\') { escaped = true; continue; }
                if (ch === quote) quote = '';
            } else if (ch === '"' || ch === "'") quote = ch;
            else if (ch === '(') depth += 1;
            else if (ch === ')' && --depth === 0) break;
        }
        return { detected: true, toolName: tool.name, reason: depth > 0 ? 'unclosed_tool_call' : 'malformed_tool_call' };
    }

    // Check bare `registeredName(` at the start of any line (even after prose).
    const bareCallRe = /(?:^|\n)[ \t]*(?:[-*+][ \t]+)?[*_`]*([\w.:-]+)\s*\(/gi;
    let match;
    while ((match = bareCallRe.exec(stripped))) {
        const tool = registry.get(String(match[1] || '').toLowerCase());
        if (!tool) continue;

        const openIndex = bareCallRe.lastIndex;
        let depth = 1, quote = '', escaped = false, pos = openIndex;
        for (; pos < stripped.length; pos++) {
            const ch = stripped[pos];
            if (quote) {
                if (escaped) { escaped = false; continue; }
                if (ch === '\\') { escaped = true; continue; }
                if (ch === quote) quote = '';
            } else if (ch === '"' || ch === "'") {
                quote = ch;
            } else if (ch === '(') {
                depth += 1;
            } else if (ch === ')' && --depth === 0) {
                break;
            }
        }

        if (depth > 0) {
            return { detected: true, toolName: tool.name, reason: 'unclosed_bare_tool_call' };
        }

        const afterClose = stripped.slice(pos + 1).trim();
        const restOfLine = stripped.slice(pos + 1).split(/\r?\n/, 1)[0].trim().replace(/[*_`]+$/g, '').trim();
        const inside = stripped.slice(openIndex, pos);
        const insideTrimmed = inside.trim();
        const isAtStart = !stripped.slice(0, match.index).replace(/(?:Thought|思考)[:：][\s\S]*/i, '').trim();
        const hasMarkupInside = /<(?:arg_value|parameter)\b/i.test(inside);
        const endsLineCleanly = !restOfLine || restOfLine === ';';
        const looksLikeCallArgs = insideTrimmed === ''
            || /^["'{[]/.test(insideTrimmed)
            || inside.includes('\n')
            || (tool.params.length > 0 && new RegExp(`^(?:${tool.params.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*[:=]`, 'i').test(insideTrimmed));
        const prevLine = stripped.slice(0, match.index).split(/\r?\n/).pop() || '';
        const looksLikeExampleLabel = /(?:example|for instance|e\.g\.|示例|比如|例如)\s*[:：]?\s*$/i.test(prevLine);

        if (hasMarkupInside || (endsLineCleanly && looksLikeCallArgs && (!looksLikeExampleLabel || isAtStart || !afterClose))) {
            return { detected: true, toolName: tool.name, reason: 'bare_tool_call' };
        }
    }

    // If the entire non-thought output is ONLY a fenced code block (or inline code) containing tool syntax
    // with zero conversational prose outside it, treat it as a leaked tool call rather than a reply.
    if (!trimmed && rawWithoutThink) {
        const unfenced = rawWithoutThink
            .replace(/^(?:`{3,}|~{3,})[^\n]*\r?\n?/, '')
            .replace(/\r?\n?(?:`{3,}|~{3,})\s*$/, '')
            .replace(/^`+|`+$/g, '')
            .trim();
        if (unfenced && (
            parseToolCalls(unfenced, registry).length > 0
            || detectMalformedToolCall(unfenced, registry).detected
        )) {
            return { detected: true, toolName: '', reason: 'fenced_tool_call' };
        }
    }

    return { detected: false, toolName: '', reason: '' };
}

// Remove leaked/malformed tool call syntax from visible prose so error messages or
// prefaces never dump raw Tool:/terminal(...)/DSML commands to the user.
function stripLeakedToolSyntax(text, registry) {
    let cleaned = parseModelToolMarkup(String(text || '')).text;
    cleaned = cleaned.replace(/<\s*(?:\||｜)\s*tool(?:▁|_|\s)*[^>]*>[\s\S]*$/i, '');
    const consumeBalancedTail = (lines, startLine, openCh, closeCh, startCol) => {
        let depth = 0, quote = '', escaped = false;
        for (let lineIdx = startLine; lineIdx < lines.length; lineIdx++) {
            const line = lines[lineIdx];
            const colFrom = lineIdx === startLine ? startCol : 0;
            for (let col = colFrom; col < line.length; col++) {
                const ch = line[col];
                if (quote) {
                    if (escaped) { escaped = false; continue; }
                    if (ch === '\\') { escaped = true; continue; }
                    if (ch === quote) quote = '';
                } else if (ch === '"' || ch === "'") {
                    quote = ch;
                } else if (ch === openCh) {
                    depth += 1;
                } else if (ch === closeCh && --depth === 0) {
                    return { balanced: true, endLine: lineIdx, afterCol: col + 1 };
                }
            }
        }
        return { balanced: false, endLine: lines.length - 1, afterCol: lines[lines.length - 1].length };
    };
    const lines = cleaned.split(/\r?\n/);
    const kept = [];
    let inFence = false, fenceChar = '', fenceLen = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fenceMatch = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (fenceMatch) {
            const ch = fenceMatch[1][0], len = fenceMatch[1].length;
            if (!inFence) { inFence = true; fenceChar = ch; fenceLen = len; }
            else if (ch === fenceChar && len >= fenceLen && /^[ \t]*$/.test(line.slice(fenceMatch[0].length))) { inFence = false; }
            kept.push(line);
            continue;
        }
        if (inFence) {
            kept.push(line);
            continue;
        }
        const toolHeader = /^[ \t]*(?:(?:[-*+]|\d+\.)[ \t]+)?[*_`]*\s*(?:Tool|工具)[*_`]*[:：][*_`]*/i.exec(line);
        if (toolHeader) {
            const after = line.slice(toolHeader[0].length);
            const openParenOffset = after.search(/[\w.:-]+\s*\(/);
            if (openParenOffset >= 0) {
                const parenCol = toolHeader[0].length + line.slice(toolHeader[0].length).indexOf('(', openParenOffset);
                const res = consumeBalancedTail(lines, i, '(', ')', parenCol);
                if (!res.balanced) break;
                i = res.endLine;
                const trailing = lines[i].slice(res.afterCol).trim();
                if (trailing) kept.push(trailing);
                continue;
            }
            continue;
        }
        if (registry && typeof registry.get === 'function') {
            const bare = /^[ \t]*(?:[-*+][ \t]+)?[*_`]*([\w.:-]+)\s*\(/.exec(line);
            if (bare && registry.get(bare[1].toLowerCase())) {
                const parenCol = line.indexOf('(', bare[0].length - 1);
                const res = consumeBalancedTail(lines, i, '(', ')', parenCol);
                if (!res.balanced) break;
                i = res.endLine;
                const trailing = lines[i].slice(res.afterCol).trim();
                if (trailing) kept.push(trailing);
                continue;
            }
            const jsonTool = /^[ \t]*\{\s*"(?:name|tool|function)"\s*:/.exec(line);
            if (jsonTool) {
                const braceCol = line.indexOf('{');
                const res = consumeBalancedTail(lines, i, '{', '}', braceCol);
                if (!res.balanced) break;
                i = res.endLine;
                const trailing = lines[i].slice(res.afterCol).trim();
                if (trailing) kept.push(trailing);
                continue;
            }
        }
        kept.push(line);
    }
    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parseMcpArguments(args, tool) {
    const properties = tool.mcp.schema.properties || {};
    let result;
    if (args.length === 1 && args[0].trim().startsWith('{')) {
        result = JSON.parse(args[0]);
    } else {
        result = {};
        args.forEach((arg, index) => {
            const named = arg.match(/^(\w+)\s*[:=]\s*([\s\S]*)$/);
            const key = named && Object.hasOwn(properties, named[1]) ? named[1] : tool.params[index];
            if (!key) throw new Error('Too many MCP arguments.');
            const raw = named && key === named[1] ? named[2] : arg;
            if (!raw && !tool.mcp.schema.required?.includes(key)) return;
            const types = [properties[key]?.type].flat().filter(Boolean);
            let value = decodeArgument(raw);
            if (types.some(type => ['object', 'array', 'boolean', 'number', 'integer', 'null'].includes(type))) {
                try { value = JSON.parse(raw); } catch (error) { if (!types.includes('string')) throw error; }
            }
            Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
        });
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('MCP arguments must be a JSON object.');
    for (const key of tool.mcp.schema.required || []) {
        if (!Object.hasOwn(result, key)) throw new Error(`Missing required MCP argument: ${key}`);
    }
    for (const [key, value] of Object.entries(result)) {
        const schema = properties[key];
        if (!schema) {
            if (tool.mcp.schema.additionalProperties === false) throw new Error(`Unknown MCP argument: ${key}`);
            continue;
        }
        const types = [schema.type].flat().filter(Boolean);
        const matchesType = type => type === 'null' ? value === null : type === 'array' ? Array.isArray(value)
            : type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
                : type === 'integer' ? Number.isInteger(value) : typeof value === type;
        if (types.length && !types.some(matchesType)) throw new Error(`Invalid type for MCP argument: ${key}; expected ${types.join(' or ')}`);
        if (Array.isArray(schema.enum) && !schema.enum.some(option => JSON.stringify(option) === JSON.stringify(value))) {
            throw new Error(`Invalid value for MCP argument: ${key}`);
        }
    }
    return result;
}

module.exports = {
    createToolRegistry,
    renderToolCatalog,
    parseToolCalls,
    parseMcpArguments,
    normalizeRespondText,
    formatToolCallForHistory,
    stripParsedToolCalls,
    detectMalformedToolCall,
    stripLeakedToolSyntax,
};
