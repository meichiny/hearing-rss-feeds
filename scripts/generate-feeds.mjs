// GitHub Actions 定时生成静态 RSS XML：WSA + Starkey + GN/Widex + Demant + Amplifon + Cochlear + ENT
// 纯 Node 原生实现（无需 npm install），从各无 RSS 的官网抓取并覆盖写出 feeds/*.xml
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';

const OUT_DIR = process.env.OUT_DIR || './feeds';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const DETAIL_CONCURRENCY = Number(process.env.DETAIL_CONCURRENCY ?? 6);
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c',
    ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', trade: '\u2122',
    reg: '\u00ae', copy: '\u00a9', eacute: '\u00e9', egrave: '\u00e8',
};

// 若本机设置了 HTTPS_PROXY（本地调试常见），通过 CONNECT 隧道连接；GitHub Actions 无此变量时直连
function proxyConnect(proxyUrl, targetUrl) {
    return new Promise((resolve, reject) => {
        const p = new URL(proxyUrl);
        const t = new URL(targetUrl);
        const dest = `${t.hostname}:${t.port || 443}`;
        const req = http.request({
            host: p.hostname,
            port: Number(p.port) || 80,
            method: 'CONNECT',
            path: dest,
            headers: { host: dest },
        });
        req.on('connect', (res, socket) => {
            if (res.statusCode !== 200) {
                reject(new Error(`proxy CONNECT ${res.statusCode}`));
                return;
            }
            // CONNECT 建立的是明文隧道，必须再包一层 TLS 才能交给 https.request
            const secure = tls.connect({ socket, servername: t.hostname });
            secure.once('secureConnect', () => resolve(secure));
            secure.once('error', reject);
        });
        req.on('error', reject);
        req.end();
    });
}

// 用 node:http(s) 而非内置 fetch：Amplifon 的 CSP 响应头超过 21 KB，会触发 undici 默认 16 KB 的 HeadersOverflowError
async function rawRequest(url, { method = 'GET', headers = {}, body, redirects = 5, useProxy = false } = {}) {
    const u = new URL(url);
    const proxy = useProxy && u.protocol === 'https:' ? (process.env.HTTPS_PROXY || process.env.https_proxy) : '';
    const socket = proxy ? await proxyConnect(proxy, url) : undefined;
    const mod = u.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        const req = mod.request(u, {
            method,
            maxHeaderSize: 131072,
            timeout: 15000,
            ...(socket ? { createConnection: () => socket } : {}),
            headers: {
                'user-agent': UA,
                'accept-encoding': 'gzip, deflate',
                ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
                ...headers,
            },
        }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
                res.resume();
                const next = new URL(res.headers.location, u).href;
                rawRequest(next, { method: method === 'POST' && res.statusCode === 303 ? 'GET' : method, headers, body, redirects: redirects - 1, useProxy })
                    .then(resolve, reject);
                return;
            }
            const chunks = [];
            let stream = res;
            if (res.headers['content-encoding'] === 'gzip') {
                stream = res.pipe(zlib.createGunzip());
            } else if (res.headers['content-encoding'] === 'deflate') {
                stream = res.pipe(zlib.createInflate());
            }
            stream.on('data', (c) => chunks.push(c));
            stream.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
            stream.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error(`timeout: ${url}`)));
        req.on('error', reject);
        if (body) {
            req.write(body);
        }
        req.end();
    });
}

async function fetchWithRetry(url, options = {}, retries = 2) {
    const { headers = {}, method = 'GET', body } = options;
    const hasProxy = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);
    const once = async (useProxy) => {
        const res = await rawRequest(url, { headers, method, body, useProxy });
        if (res.status < 200 || res.status >= 300) {
            throw new Error(`${url} -> HTTP ${res.status}`);
        }
        return res.text;
    };
    let lastErr;
    for (let i = 0; i <= retries; i++) {
        try {
            return await once(false);
        } catch (err) {
            lastErr = err;
            // 直连失败且本机配了代理时再试代理（本地调试用；Actions 无代理环境变量）
            if (hasProxy) {
                try {
                    return await once(true);
                } catch (proxyErr) {
                    lastErr = proxyErr;
                }
            }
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
        .replace(/&([a-z]+);/gi, (all, name) => (NAMED_ENTITIES[name.toLowerCase()] ?? all));
}

function cdata(str) {
    return `<![CDATA[${String(str ?? '').replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
}

function cleanHtml(html) {
    return decodeEntities(String(html ?? '')
        .replace(/<(script|style|iframe|noscript)\b[\s\S]*?<\/\1>/gi, ''))
        .replace(/\s+/g, ' ')
        .trim();
}

// 按 div 嵌套深度精确提取一个 <div class="..."> 区块，避免正文内嵌套标签导致正则截断
function extractDiv(html, startRe) {
    const m = startRe.exec(html);
    if (!m) {
        return '';
    }
    const openEnd = html.indexOf('>', m.index);
    if (openEnd < 0) {
        return '';
    }
    const innerStart = openEnd + 1;
    let depth = 1;
    const tagRe = /<div\b|<\/div>/gi;
    tagRe.lastIndex = innerStart;
    let tag;
    while ((tag = tagRe.exec(html))) {
        if (tag[0].startsWith('</')) {
            depth -= 1;
            if (depth === 0) {
                return html.slice(innerStart, tag.index);
            }
        } else {
            depth += 1;
        }
    }
    return html.slice(innerStart);
}

// 统一日期解析：Sitecore 20260203T230200Z / ISO / "Dec 29, 2026" / "3 November" / "November 30, 2026 at 06:05 pm"
function parseDateText(text, fallbackYear) {
    const s = decodeEntities(text || '').trim();
    let m;
    if ((m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s))) {
        const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
        return Number.isNaN(d.getTime()) ? undefined : d.toUTCString();
    }
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
        const d = new Date(s);
        return Number.isNaN(d.getTime()) ? undefined : d.toUTCString();
    }
    if ((m = /([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(s))) {
        const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
        if (mon !== undefined) {
            return new Date(Date.UTC(Number(m[3]), mon, Number(m[2]))).toUTCString();
        }
    }
    // "9 December, 2026"（Cochlear）与 "3 November #hearingcare"（Demant，年份由所在年份标题补齐）
    if ((m = /^(\d{1,2})\s+([A-Za-z]{3,9})\.?(?:,?\s+(\d{4}))?/.exec(s))) {
        const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
        const year = Number(m[3] || fallbackYear);
        if (mon !== undefined && year) {
            return new Date(Date.UTC(year, mon, Number(m[1]))).toUTCString();
        }
    }
    return undefined;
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

// 统一补正文：失败时保留原 description（标题或列表摘要），不中断整份订阅
async function attachFullText(label, entries) {
    let ok = 0;
    const result = await mapLimit(entries, DETAIL_CONCURRENCY, async (entry) => {
        if (!entry.fullTextUrl) {
            return entry;
        }
        try {
            const detail = await fetchWithRetry(entry.fullTextUrl);
            const body = entry.extractBody(detail);
            if (body && body.length > 120) {
                ok += 1;
                const { fullTextUrl, extractBody, ...rest } = entry;
                return { ...rest, description: cleanHtml(body) };
            }
            console.warn(`[${label}] no body matched for ${entry.fullTextUrl}`);
        } catch (err) {
            console.warn(`[${label}] full text skipped for ${entry.fullTextUrl}: ${err.message}`);
        }
        const { fullTextUrl, extractBody, ...rest } = entry;
        return rest;
    });
    console.log(`[${label}] full text: ${ok}/${entries.length}`);
    return result;
}

// ---------------- WSA ----------------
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

// ---------------- Starkey ----------------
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
            const link = new URL(decodeEntities(a[1]), base).href;
            return {
                title,
                link,
                description: title,
                pubDate: parseDateText(p?.[1]),
                fullTextUrl: link,
                extractBody: (detail) => /<div class="PressReleaseV2-module__[^"]*__copy">([\s\S]*?)<\/div>\s*<\/div>/.exec(detail)?.[1],
            };
        })
        .filter(Boolean);
    return attachFullText('starkey', list);
}

// ---------------- GN / Widex（/Newsroom/News#!#YYYY|English|PressRelease） ----------------
async function gnItems() {
    const base = 'https://www.gn.com';
    const year = new Date().getUTCFullYear();
    const rawLists = await Promise.all(
        [year, year - 1].map((y) =>
            fetchWithRetry(`${base}/api/news?year=${y}&newslanguage=English`, { accept: 'application/json' }).catch(() => '[]')
        )
    );
    const entries = rawLists
        .flatMap((raw) => {
            try {
                return JSON.parse(raw);
            } catch {
                return [];
            }
        })
        .filter((x) => x.Type === 'PressRelease' && x.Title && x.Url)
        .map((x) => {
            const link = new URL(x.Url, base).href;
            const title = decodeEntities(x.Title).replace(/\s+/g, ' ').trim();
            return {
                title,
                link,
                description: title,
                pubDate: parseDateText(x.DisplayDate),
                fullTextUrl: link,
                extractBody: (detail) => extractDiv(detail, /<div class="newsitem__text">/)
                    .replace(/<h1[\s\S]*?<\/h1>/i, '')
                    .replace(/<h3[\s\S]*?<\/h3>/gi, ''),
            };
        });
    return attachFullText('gn-widex', entries);
}

// ---------------- Demant ----------------
async function demantItems() {
    const base = 'https://www.demant.com';
    const html = await fetchWithRetry(`${base}/about/latest-news`);
    // 用年份标题切分，补齐列表项里只有 "3 November" 的日期
    const parts = html.split(/(?:What happ?ened at Demant in )(\d{4})/i);
    const entries = [];
    for (let i = 1; i + 1 < parts.length; i += 2) {
        const year = parts[i];
        const section = parts[i + 1];
        const cards = section.match(/<li class="image-spot-element">[\s\S]*?<\/li>/g) || [];
        for (const card of cards) {
            const d = /<p class="image-spot-element-image-description">([\s\S]*?)<\/p>/i.exec(card);
            const h = /<div class="image-spot-element-header">[\s\S]*?<h2[^>]*>([\s\S]*?)<\/h2>/i.exec(card);
            const a = /<div class="image-spot-element-text">[\s\S]*?<a[^>]+href="([^"]+)"/i.exec(card);
            if (!h || !a || !a[1].startsWith('/about/latest-news/')) {
                continue;
            }
            // 官网个别旧卡片只写了 #标签、漏填日期（如 row-5-oticon-my-music），跳过以免 pubDate 缺失导致排序异常
            const pubDate = parseDateText(d?.[1], year);
            if (!pubDate) {
                console.warn(`[demant] skipped undated card: ${a[1]}`);
                continue;
            }
            const title = decodeEntities(h[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
            const link = new URL(a[1], base).href;
            entries.push({
                title,
                link,
                description: title,
                pubDate,
                fullTextUrl: link,
                extractBody: (detail) => {
                    const block = extractDiv(detail, /<div class="component rich-text\s*"/);
                    return extractDiv(block, /<div class="component-content">/).replace(/<h1[\s\S]*?<\/h1>/i, '');
                },
            });
        }
    }
    // 官网列表存在 2 条重复链接，按 link 去重后补正文
    const unique = [...new Map(entries.map((e) => [e.link, e])).values()];
    return attachFullText('demant', unique);
}

// ---------------- Amplifon ----------------
async function amplifonItems() {
    const base = 'https://corporate.amplifon.com';
    const html = await fetchWithRetry(`${base}/en/investors/press-releases`);
    const cards = [...html.matchAll(/<div class="row o-019-article-box-item">/g)]
        .map((m) => extractDiv(html.slice(m.index), /<div class="row o-019-article-box-item">/));
    const entries = cards
        .map((card) => {
            const t = /<p class="download-itemName">([\s\S]*?)<\/p>/i.exec(card);
            const d = /<span class="o19bPubText">([^<]*)<\/span>/i.exec(card);
            const a = /<a[^>]+href="([^"]*\/en\/investors\/press-releases\/[^"]+)"[^>]*>READ<\/a>/i.exec(card);
            if (!t || !a) {
                return null;
            }
            const title = decodeEntities(t[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
            const link = new URL(a[1], base).href;
            return {
                title,
                link,
                description: title,
                pubDate: parseDateText(d?.[1]),
                fullTextUrl: link,
                extractBody: (detail) => [...detail.matchAll(/<div class="text-container richtext-container">/g)]
                    .map((m) => extractDiv(detail.slice(m.index), /<div class="text-container richtext-container">/))
                    .sort((x, y) => y.length - x.length)[0],
            };
        })
        .filter(Boolean);
    return attachFullText('amplifon', entries);
}

// ---------------- Cochlear（Sitecore JSS GraphQL 公开端点） ----------------
const COCHLEAR_GQL = 'https://www.cochlear.com/api/cochlear?sc_apikey=%7BC373F5B9-AE6C-4E7B-B746-EEACB3D8EA0C%7D';
const COCHLEAR_ROOT = '/sitecore/content/Cochlear-AU/Corporate/Media/Media releases/Media releases';

async function cochlearGraphql(query) {
    const raw = await fetchWithRetry(COCHLEAR_GQL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query }),
    });
    const json = JSON.parse(raw);
    if (json.errors?.length) {
        throw new Error(`Cochlear GraphQL: ${json.errors.map((e) => e.message).join('; ')}`);
    }
    return json.data;
}

async function cochlearItems() {
    const root = await cochlearGraphql(`query { item(path: "${COCHLEAR_ROOT}", language: "en") { children { name path } } }`);
    const thisYear = new Date().getUTCFullYear();
    const yearDirs = (root.item?.children || [])
        .filter((c) => /^\d{4}$/.test(c.name) && Number(c.name) >= thisYear - 1)
        .sort((a, b) => Number(b.name) - Number(a.name));
    const lists = await Promise.all(
        yearDirs.map((dir) => cochlearGraphql(`query { item(path: "${dir.path}", language: "en") { children { name url t: field(name:"Title"){value} d: field(name:"DateTime"){value} desc: field(name:"description"){value} } } }`))
    );
    const entries = lists
        .flatMap((data) => data.item?.children || [])
        .filter((x) => x.t?.value)
        .map((x) => {
            const title = decodeEntities(x.t.value).replace(/\s+/g, ' ').trim();
            const link = String(x.url || '').replace(/^https?:\/\/[^/]+/, 'https://www.cochlear.com');
            return {
                title,
                link,
                description: title,
                pubDate: parseDateText(x.desc?.value || x.d?.value),
                fullTextUrl: link,
                extractBody: (detail) => {
                    const m = /<script type="application\/json" id="__JSS_STATE__">([\s\S]*?)<\/script>/.exec(detail);
                    if (!m) {
                        return '';
                    }
                    try {
                        const state = JSON.parse(m[1]);
                        const placeholders = state.sitecore?.route?.placeholders || {};
                        for (const comps of Object.values(placeholders)) {
                            for (const comp of comps) {
                                if (comp.componentName === 'RichText' && comp.fields?.richText?.value) {
                                    return comp.fields.richText.value;
                                }
                            }
                        }
                    } catch {
                        return '';
                    }
                    return '';
                },
            };
        });
    return attachFullText('cochlear', entries);
}

// ---------------- ENT & Audiology News ----------------
async function entItems() {
    const base = 'https://www.entandaudiologynews.com';
    const pageCount = 3;
    const pages = await Promise.all(
        Array.from({ length: pageCount }, (_, i) =>
            fetchWithRetry(`${base}/industry-news/${i === 0 ? '' : `?p=${i + 1}`}`).catch(() => '')
        )
    );
    const entries = pages
        .flatMap((html) => {
            const cards = [...html.matchAll(/<div class="media boxedItem/g)]
                .map((m) => extractDiv(html.slice(m.index), /<div class="media boxedItem[^"]*"/));
            return cards.map((card) => {
                const a = /<h2 class="media-heading h3"[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(card);
                const d = /<meta itemprop="datePublished" content="([^"]+)"/i.exec(card);
                const p = /<div class="media-body">[\s\S]*?<p>([\s\S]*?)<\/p>/i.exec(card);
                if (!a) {
                    return null;
                }
                const title = decodeEntities(a[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
                const link = new URL(decodeEntities(a[1]), base).href;
                return {
                    title,
                    link,
                    description: decodeEntities(p?.[1] || title).replace(/<[^>]+>/g, '').trim(),
                    pubDate: parseDateText(d?.[1]),
                    fullTextUrl: link,
                    extractBody: (detail) => [...detail.matchAll(/<div class="mainContentItem[^"]*richTextEditor">/g)]
                        .map((m) => extractDiv(detail.slice(m.index), /<div class="mainContentItem[^"]*richTextEditor">/))
                        .sort((x, y) => y.length - x.length)[0],
                };
            }).filter(Boolean);
        });
    return attachFullText('ent', entries);
}

async function main() {
    await fs.mkdir(OUT_DIR, { recursive: true });
    const builtAt = new Date().toUTCString();
    const thisYear = new Date().getUTCFullYear();

    const tasks = [
        ['wsa.xml', 'WSA Press releases', 'https://www.wsa.com/media/press-releases/', 'Press releases from WSA', wsaItems],
        ['starkey.xml', 'Starkey Press releases', 'https://www.starkey.com/press/press-releases', 'Press releases from Starkey', starkeyItems],
        ['gn-widex.xml', 'GN / Widex Press releases', `https://www.gn.com/Newsroom/News#!#${thisYear}%7CEnglish%7CPressRelease`, 'Press releases from GN Store Nord (Widex / ReSound / Jabra)', gnItems],
        ['demant.xml', 'Demant Latest news', 'https://www.demant.com/about/latest-news', 'Latest news from Demant', demantItems],
        ['amplifon.xml', 'Amplifon Press releases', 'https://corporate.amplifon.com/en/investors/press-releases', 'Press releases from Amplifon', amplifonItems],
        ['cochlear.xml', 'Cochlear Media releases', 'https://www.cochlear.com/au/en/corporate/media/media-releases/media-releases', 'Media releases from Cochlear', cochlearItems],
        ['ent-audiology-news.xml', 'ENT & Audiology News — Industry News', 'https://www.entandaudiologynews.com/industry-news/', 'Industry news from ENT & Audiology News', entItems],
    ];

    const results = await Promise.all(tasks.map(async ([file, title, link, description, fn]) => {
        const items = await fn();
        return [file, toRss({ title, link, description }, items, builtAt)];
    }));

    for (const [name, xml] of results) {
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
