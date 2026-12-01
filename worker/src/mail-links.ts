// Preserve button destinations when a multipart mail's plain text omits URLs.
// This is bounded metadata for the private reader, not rendered HTML.
export function extractMailLinks(html: string): string[] {
    const source = String(html || '').slice(0, 262144)
        .replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
    const links = new Set<string>();
    for (const match of source.matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)) {
        const href = (match[1] ?? match[2] ?? match[3] ?? '').replace(/&amp;/gi, '&').replace(/&#(x[\da-f]+|\d+);/gi, (_, code: string) => {
            const value = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code);
            return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '';
        }).trim();
        if (!href || href.length > 2048) continue;
        try {
            const url = new URL(href);
            if (url.protocol !== 'https:' || url.username || url.password) continue;
            links.add(url.href);
            if (links.size >= 32) break;
        } catch { /* Ignore malformed destinations without making requests. */ }
    }
    return [...links];
}
