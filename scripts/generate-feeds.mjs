// GitHub Actions 定时生成静态 RSS XML：WSA + Starkey
// 纯 Node 原生实现（无需 npm install），从两个无 RSS 的官网抓取并覆盖写出 feeds/wsa.xml、feeds/starkey.xml
import fs from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = process.env.OUT_DIR || './feeds';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const STARKEY_FULL_LIMIT = Number(process.env.STARKEY_FULL_LIMIT ?? 10);
const STARKEY_CONCURRENCY = 3;

async function fetchWithRetry(url, headers = {}, retries = 2) {
    let lastErr;
    for (let i = 0; i <= retries; i++) {
        try {
            const res = await fetch(url, { headers: { 'user-agent': UA, ...headers }, signal: AbortSignal.timeout(30000) });
            if (!res.ok) {
                throw new Error(`${url} -> HTTP ${res.status}`);
            }
            return await res.text();
        } catch (err) {
            lastErr = err;
            if (i < retries) {
                await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
            }
        }
    }
    throw lastErr;
}

function escapeXml(str) {
    return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function decodeEntities(str) {
    return String(str ?? '')
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, ' ');
}

function cdata(str) {
    return `<![CDATA[${String(str ?? '').replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
}

function toRss(channel, items, builtAt) {
    const body = items
        .map((item) => {
            const pub = item.pubDate ? `<pubDate>${escapeXml(item.pubDate)}</pubDate>` : '';
            return `<item><title>${escapeXml(item.title)}</title><link>${escapeXml(item.link)}</link><description>${cdata(item.description || item.title)}</description>${pub}</item>`;
        })
        .join('');
    return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>${escapeXml(channel.title)}</title><link>${escapeXml(channel.link)}</link><description>${escapeXml(channel.description)}</description><language>en</language><lastBuildDate>${escapeXml(builtAt)}</lastBuildDate>${body}</channel></rss>\n`;
}

async function wsaItems() {
    const raw = await fetchWithRetry('https://www.wsa.com/wp-json/ss/v2/press-releases', { accept: 'application/json' });
    const { items = [] } = JSON.parse(raw);
    return items.map((entry) => {
        const image = entry.acf?.image?.url;
        const body = entry.acf?.rich_text || '';
        return {
            title: decodeEntities(entry.post_title || '').trim(),
            link: new URL(entry.link, 'https://www.wsa.com/').href,
            description: [image ? `<img referrerpolicy="no-referrer" src="${image}">` : '', body].join(''),
            pubDate: entry.post_date_gmt ? new Date(`${entry.post_date_gmt.replace(' ', 'T')}Z`).toUTCString() : undefined,
        };
    });
}

function parseDateOnly(text) {
    const m = /^([a-z]{3})\s+(\d{1,2}),\s*(\d{4})$/i.exec((text || '').trim());
    if (!m || MONTHS[m[1].toLowerCase()] === undefined) {
        return undefined;
    }
    const iso = `${m[3]}-${String(MONTHS[m[1].toLowerCase()] + 1).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}T00:00:00Z`;
    return Number.isNaN(new Date(iso).getTime()) ? undefined : new Date(iso).toUTCString();
}

async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let cursor = 0;
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (cursor < items.length) {
                const i = cursor++;
                out[i] = await fn(items[i], i);
            }
        })
    );
    return out;
}

async function starkeyItems() {
    const base = 'https://www.starkey.com';
    const html = await fetchWithRetry(`${base}/press/press-releases?n=30`);
    const blocks = html.match(/<div id="article\d+" class="[^"]*PressReleaseList-module__[^"]*feedItem"[^>]*>[\s\S]*?<\/div>/g) || [];
    const list = blocks
        .map((block) => {
            const a = /<h4>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h4>/.exec(block);
            const p = /<p>([^<]+)<\/p>/.exec(block);
            if (!a) {
                return null;
            }
            const title = decodeEntities(a[2]).trim();
            return {
                title,
                link: new URL(decodeEntities(a[1]), base).href,
                description: title,
                pubDate: parseDateOnly(p?.[1]),
            };
        })
        .filter(Boolean);

    return mapLimit(list, STARKEY_CONCURRENCY, async (entry, index) => {
        if (index >= STARKEY_FULL_LIMIT) {
            return entry;
        }
        try {
            const detail = await fetchWithRetry(entry.link);
            const m = /<div class="PressReleaseV2-module__[^"]*__copy">([\s\S]*?)<\/div>\s*<\/div>/.exec(detail);
            if (m) {
                return { ...entry, description: m[1] };
            }
        } catch (err) {
            console.warn(`[starkey] full text skipped for ${entry.link}: ${err.message}`);
        }
        return entry;
    });
}

async function main() {
    await fs.mkdir(OUT_DIR, { recursive: true });
    const builtAt = new Date().toUTCString();

    const [wsa, starkey] = await Promise.all([wsaItems(), starkeyItems()]);
    const feeds = [
        ['wsa.xml', toRss({ title: 'WSA Press releases', link: 'https://www.wsa.com/media/press-releases/', description: 'Press releases from WSA' }, wsa, builtAt)],
        ['starkey.xml', toRss({ title: 'Starkey Press releases', link: 'https://www.starkey.com/press/press-releases', description: 'Press releases from Starkey' }, starkey, builtAt)],
    ];
    for (const [name, xml] of feeds) {
        const target = path.join(OUT_DIR, name);
        await fs.writeFile(target, xml, 'utf8');
        console.log(`${target}: ${(Buffer.byteLength(xml) / 1024).toFixed(1)} KB, ${(xml.match(/<item>/g) || []).length} items`);
    }
    console.log(`Generated at ${builtAt}`);
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
