'use strict';

const tags = ['<toolcall>', '<tool_call>', '</toolcall>', '</tool_call>', '<function_calls>', '</function_calls>', '<function_call>', '</function_call>', '<invoke>', '</invoke>', '<call>', '</call>', '<parameter>', '</parameter>', '<tool_use>', '</tool_use>', '<tool_code>', '</tool_code>', '<arg_value>', '</arg_value>'];
const searchCall = /^\s*search\s*\(\s*query\s*[:=]\s*<arg_value>([^<]{1,1200})<\/arg_value>\s*\)/i;
const DSML_TAG_NAMES = '(?:function_calls|tool_calls?|calls?|invoke|parameter|result|outputs?)';
const DSML_TAG = `<\\/?\\s*(?:\\||｜|\\s)*DSML(?:\\||｜|\\s)*${DSML_TAG_NAMES}(?:\\s+[^>]*)?>`;
const DSML_OPEN_RE = /^<\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*(function_calls|tool_calls?|calls?|invoke|parameter|result|outputs?)(?:\s+[^>]*)?>$/i;
const DSML_CLOSE_PREFIX_RE = /^<\/\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*(?:function_calls|tool_calls?|calls?|invoke|parameter|result|outputs?)\s*>/i;
const DSML_OPEN_PREFIX_RE = /^<\s*(?:\||｜|\s)*DSML(?:\||｜|\s)*(function_calls|tool_calls?|calls?|invoke|parameter|result|outputs?)(?:\s+[^>]*)?>/i;
const HYBRID_DSML_PREFIX = '(?:(?:Tool|工具)[:：][ \\t]*)?[\\w.:-]+\\s*\\(\\s*(?=<\\s*(?:\\||｜|\\s)*DSML)';
const DEEPSEEK_TOOL_TAG = '<\\s*(?:\\||｜)\\s*tool(?:▁|_|\\s)*(?:calls?(?:▁|_|\\s)*(?:begin|end)|outputs?(?:▁|_|\\s)*(?:begin|end)|sep)\\s*(?:\\||｜)\\s*>';
const DEEPSEEK_TOOL_OPEN_RE = /^<\s*(?:\||｜)\s*(tool(?:▁|_|\\s)*(?:calls?|outputs?))(?:▁|_|\s)*begin\s*(?:\||｜)\s*>$/i;
const XML_TOOL_OPEN_TAG = '<(?:tool_?call(?:\\s+[^>]*)?|function_calls?(?:\\s+[^>]*)?|tool_use(?:\\s+[^>]*)?|tool_code(?:\\s+[^>]*)?|invoke\\s+[^>]*\\bname\\s*=[^>]*|call\\s+[^>]*\\bname\\s*=[^>]*|call:[\\w.:-]+(?:[\\s{][^>]*)?)>';
const XML_TOOL_CLOSE_TAG = '<\\/(?:tool_?call|function_calls?|tool_use|tool_code|invoke|call(?::[\\w.:-]+)?|parameter|arg_value)\\s*>';
const XML_TOOL_PARAM_TAG = '<(?:parameter\\s+[^>]*\\bname\\s*=[^>]*|arg_value)>';
const XML_TOOL_OPEN_BLOCK_RE = /^<(function_calls?|tool_use|tool_code|invoke|call(?::[\w.:-]+)?|parameter)(?:[\s:>{][\s\S]*)?>$/i;
const DSML_PARTIAL_TAIL_RE = /<\s*\/?\s*(?:(?:tool_?(?:call|use|code)|function_calls?|invoke|call(?::[\w.:-]+|\s+\w)|\bparameter\b|arg_value)[\s\S]*$|(?:\||｜|\s)*(?:\||｜)[\s\S]*$)/i;

function findDsmlBlockEnd(text, fromIndex, tagName) {
    const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const closePattern = new RegExp(
        `<\\/\\s*(?:\\||｜|\\s)*DSML(?:\\||｜|\\s)*${escapedTag}\\s*>`,
        'ig'
    );
    closePattern.lastIndex = fromIndex;
    const match = closePattern.exec(text);
    return match ? closePattern.lastIndex : text.length;
}

function findDeepSeekBlockEnd(text, fromIndex, kind) {
    const normalizedKind = kind.replace(/[▁_\s]+/g, '(?:▁|_|\\s)*');
    const closePattern = new RegExp(
        `<\\s*(?:\\||｜)\\s*${normalizedKind}(?:▁|_|\\s)*end\\s*(?:\\||｜)\\s*>`,
        'ig'
    );
    closePattern.lastIndex = fromIndex;
    const match = closePattern.exec(text);
    return match ? closePattern.lastIndex : text.length;
}

function findXmlBlockEnd(text, fromIndex, tagName) {
    const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const closePattern = new RegExp(`<\\/${escapedTag}\\s*>`, 'ig');
    closePattern.lastIndex = fromIndex;
    const match = closePattern.exec(text);
    return match ? closePattern.lastIndex : text.length;
}

function consumeHybridDsmlTail(text, startIndex, streaming) {
    let cursor = startIndex;
    let consumedAny = false;
    while (cursor < text.length) {
        const ws = /^[\s,]*/.exec(text.slice(cursor));
        const probe = cursor + (ws ? ws[0].length : 0);
        const rest = text.slice(probe);
        if (!rest) {
            cursor = probe;
            break;
        }
        const openMatch = DSML_OPEN_PREFIX_RE.exec(rest);
        if (openMatch) {
            consumedAny = true;
            cursor = findDsmlBlockEnd(text, probe + openMatch[0].length, openMatch[1]);
            continue;
        }
        const closeMatch = DSML_CLOSE_PREFIX_RE.exec(rest);
        if (closeMatch) {
            consumedAny = true;
            cursor = probe + closeMatch[0].length;
            continue;
        }
        if (consumedAny && rest[0] === ')') {
            cursor = probe + 1;
            continue;
        }
        if (streaming && DSML_PARTIAL_TAIL_RE.test(rest)) {
            cursor = text.length;
        }
        break;
    }
    return cursor;
}

// Some providers put their search, DSML, XML, or DeepSeek tool protocol in the text channel.
// Keep that protocol out of streamed dialogue and recover explicit search requests.
function parseModelToolMarkup(text, streaming = false) {
    if (!text.includes('<')) return { text, searches: [] };
    const tokens = new RegExp(
        `^[ \\t]*(\`{3,}|~{3,})[^\\n]*(?:\\n|$)|(\`+)|<think>|${XML_TOOL_OPEN_TAG}|${XML_TOOL_PARAM_TAG}|${XML_TOOL_CLOSE_TAG}|${HYBRID_DSML_PREFIX}|${DSML_TAG}|${DEEPSEEK_TOOL_TAG}`,
        'gim'
    );
    const boundary = /<\/?tool_?call(?:\s+[^>]*)?>/ig;
    const searches = [];
    let visible = '';
    let cursor = 0;
    let codeAtEnd = false;
    let match;
    while ((match = tokens.exec(text))) {
        if (match[1]) {
            const fence = match[1];
            const closing = new RegExp('^[ \\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*\\r?(?:\\n|$)', 'gm');
            closing.lastIndex = tokens.lastIndex;
            const closed = closing.exec(text);
            tokens.lastIndex = closed ? closing.lastIndex : text.length;
            codeAtEnd = !closed;
            continue;
        }
        if (match[2]) {
            const inlineEnd = text.indexOf(match[2], tokens.lastIndex);
            const lineEnd = text.indexOf('\n', tokens.lastIndex);
            if (inlineEnd >= 0 && (lineEnd < 0 || inlineEnd < lineEnd)) {
                tokens.lastIndex = inlineEnd + match[2].length;
            } else {
                tokens.lastIndex = lineEnd < 0 ? text.length : lineEnd;
                codeAtEnd = lineEnd < 0;
            }
            continue;
        }
        if (match[0].toLowerCase() === '<think>') {
            const end = text.toLowerCase().indexOf('</think>', tokens.lastIndex);
            tokens.lastIndex = end < 0 ? text.length : end + '</think>'.length;
            continue;
        }
        const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
        const prefix = text.slice(lineStart, match.index);
        if (/^\s*>/.test(prefix)) continue;
        const quote = prefix.at(-1);
        if (quote === '"' || quote === '“') {
            const end = text.indexOf(quote === '“' ? '”' : '"', tokens.lastIndex);
            if (end >= 0) tokens.lastIndex = end + 1;
            continue;
        }
        visible += text.slice(cursor, match.index);
        cursor = tokens.lastIndex;

        if (!match[0].startsWith('<')) {
            cursor = consumeHybridDsmlTail(text, cursor, streaming);
            tokens.lastIndex = cursor;
            continue;
        }

        const dsmlOpen = DSML_OPEN_RE.exec(match[0]);
        if (dsmlOpen) {
            cursor = findDsmlBlockEnd(text, cursor, dsmlOpen[1]);
            tokens.lastIndex = cursor;
            continue;
        }
        const deepseekOpen = DEEPSEEK_TOOL_OPEN_RE.exec(match[0]);
        if (deepseekOpen) {
            cursor = findDeepSeekBlockEnd(text, cursor, deepseekOpen[1]);
            tokens.lastIndex = cursor;
            continue;
        }
        const xmlOpen = XML_TOOL_OPEN_BLOCK_RE.exec(match[0]);
        if (xmlOpen) {
            cursor = findXmlBlockEnd(text, cursor, xmlOpen[1]);
            tokens.lastIndex = cursor;
            continue;
        }
        if (match[0].startsWith('</')
            || /^<\s*(?:\||｜|\s)*DSML/i.test(match[0])
            || /^<\s*(?:\||｜)\s*tool(?:▁|_|\s)/i.test(match[0])
            || /^<arg_value>/i.test(match[0])) {
            if (/^<arg_value>/i.test(match[0])) {
                cursor = findXmlBlockEnd(text, cursor, 'arg_value');
                tokens.lastIndex = cursor;
            }
            continue;
        }

        const call = searchCall.exec(text.slice(cursor));
        if (call) {
            cursor += call[0].length;
            const query = call[1].trim().replace(/\s+/g, ' ');
            if (query) searches.push({ query, start: match.index, end: cursor });
        } else {
            boundary.lastIndex = cursor;
            const next = boundary.exec(text);
            cursor = next ? next.index : text.length;
        }
        tokens.lastIndex = cursor;
    }
    let tail = text.slice(cursor);
    if (!codeAtEnd) {
        const start = tail.lastIndexOf('<');
        const suffix = start >= 0 ? tail.slice(start) : '';
        const lowerSuffix = suffix.toLowerCase();
        if (suffix && (streaming || /^<\/?(?:tool_?c|function_c|invoke|call[:\s]|parameter|arg_value)/.test(lowerSuffix) || DSML_PARTIAL_TAIL_RE.test(suffix))
            && (tags.some(tag => tag.startsWith(lowerSuffix)) || DSML_PARTIAL_TAIL_RE.test(suffix))) {
            tail = tail.slice(0, start);
        }
    }
    return { text: visible + tail, searches };
}

function cleanSavedToolMarkup(messages) {
    const clean = content => {
        if (typeof content !== 'string') return content;
        const hasToolTag = /<tool_?call\b[^>]*>/i.test(content)
            || /<(?:function_calls?|tool_use|tool_code)\b/i.test(content)
            || /<(?:invoke|call)\b[^>]*\bname\s*=/i.test(content)
            || /<call:[\w.:-]+/i.test(content);
        const hasDsmlTag = /<\s*(?:\||｜|\s)*DSML/i.test(content);
        const hasDeepSeekTag = /<\s*(?:\||｜)\s*tool(?:▁|_|\s)*(?:calls?|outputs?|sep)/i.test(content);
        if (!hasToolTag && !hasDsmlTag && !hasDeepSeekTag) return content;
        const parsed = parseModelToolMarkup(content);
        return (parsed.searches.length || hasToolTag || hasDsmlTag || hasDeepSeekTag) ? parsed.text.trimEnd() : content;
    };
    return messages.map(message => message?.role === 'assistant' ? {
        ...message,
        ...(typeof message.content === 'string' && { content: clean(message.content) }),
        ...(Array.isArray(message.parts) && {
            parts: message.parts.map(part => part?.type === 'text' ? { ...part, content: clean(part.content) } : part),
        }),
    } : message);
}

module.exports = { parseModelToolMarkup, cleanSavedToolMarkup };
