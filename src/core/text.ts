const ENTITIES = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "]]);
const ENTITY = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;

function decodeEntity(match: string, code: string): string {
    if (code[0] === "#") {
        const n = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return n <= 0x10ffff ? String.fromCodePoint(n) : match;
    }
    return ENTITIES.get(code.toLowerCase()) ?? match;
}

export function decodeEntities(value: string): string {
    return value.replace(ENTITY, decodeEntity);
}

// Bodies come from strangers and are parsed on the server's only thread, so every step below takes linear time.

/** `html` without its script, style and head elements; one that never closes is left in. */
function withoutHidden(html: string): string {
    const unclosed = new Set<string>();
    let kept = "";
    let last = 0;
    for (const opening of html.matchAll(/<(script|style|head)/gi)) {
        const tag = opening[1]!.toLowerCase();
        if (opening.index < last || unclosed.has(tag)) continue;
        const closing = new RegExp(`</${tag}>`, "gi");
        closing.lastIndex = opening.index;
        if (!closing.test(html)) {
            unclosed.add(tag);
            continue;
        }
        kept += html.slice(last, opening.index);
        last = closing.lastIndex;
    }
    return kept + html.slice(last);
}

/** Replaces tags up to the last ">": past it no tag closes, and each "<" would scan to the end to find out. */
function replaceTags(html: string, tag: RegExp, replacement: string): string {
    const end = html.lastIndexOf(">") + 1;
    return html.slice(0, end).replace(tag, replacement) + html.slice(end);
}

/** Readable plain text from an HTML body. Never used for rendering. */
export function htmlToText(html: string): string {
    const marked = withoutHidden(html)
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, "\n");
    return replaceTags(replaceTags(marked, /<li[^>]*>/gi, "- "), /<[^>]+>/g, "")
        .replace(ENTITY, decodeEntity)
        .replace(/(?<![ \t])[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

export function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, ch => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "#39" }[ch]};`);
}

export function textToHtml(text: string): string {
    return text
        .split(/\n{2,}/)
        .map(paragraph => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`)
        .join("\n");
}

const REPLY_PREFIX = /^\s*((re|fw|fwd|rv|aw|sv|tr|res|enc)\s*(\[\d+\]\s*)?:\s*)+/i;

export function normalizeSubject(subject: string): string {
    return subject.replace(REPLY_PREFIX, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function replySubject(subject: string): string {
    return /^\s*re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
}
