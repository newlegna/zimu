import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';

const UA = { 'User-Agent': 'Mozilla/5.0 (Narra local video editor)' };

const KNOWN_ENTITIES = new Map([
  ['anthropic', ['Anthropic', 'organization']], ['openai', ['OpenAI', 'organization']],
  ['chatgpt', ['ChatGPT', 'product']], ['claude', ['Claude', 'product']],
  ['apple', ['Apple', 'organization']], ['google', ['Google', 'organization']],
  ['microsoft', ['Microsoft', 'organization']], ['amazon', ['Amazon', 'organization']],
  ['meta', ['Meta', 'organization']], ['tesla', ['Tesla', 'organization']],
  ['spacex', ['SpaceX', 'organization']], ['github', ['GitHub', 'product']],
  ['notion', ['Notion', 'product']], ['figma', ['Figma', 'product']],
  ['tiktok', ['TikTok', 'product']], ['instagram', ['Instagram', 'product']],
  ['youtube', ['YouTube', 'product']], ['twitter', ['Twitter', 'product']],
  ['jack dorsey', ['Jack Dorsey', 'person']], ['elon musk', ['Elon Musk', 'person']],
  ['sam altman', ['Sam Altman', 'person']], ['dario amodei', ['Dario Amodei', 'person']],
]);

// Never guess a company URL. Only exact, reviewed mappings can become logos.
const BRAND_DOMAINS = new Map([
  ['anthropic', 'anthropic.com'], ['claude', 'anthropic.com'],
  ['openai', 'openai.com'], ['chatgpt', 'openai.com'],
  ['apple', 'apple.com'], ['google', 'google.com'], ['microsoft', 'microsoft.com'],
  ['amazon', 'amazon.com'], ['meta', 'meta.com'], ['tesla', 'tesla.com'],
  ['spacex', 'spacex.com'], ['github', 'github.com'], ['notion', 'notion.so'],
  ['figma', 'figma.com'], ['tiktok', 'tiktok.com'], ['instagram', 'instagram.com'],
  ['youtube', 'youtube.com'], ['twitter', 'x.com'],
]);

// Predictable, concrete searches for common talking-head topics. These are
// intentionally basic: a clear stock photo is better than a clever mismatch.
const TOPIC_RULES = [
  ['Newsletter', 'person laptop email', /\b(newsletter|email list|mailing list)\b/i],
  ['Coding', 'person coding laptop', /\b(coding|programming|build(?:ing)? an app|application|software developer)\b/i],
  ['Filming', 'person video camera', /\b(filming|recording a video|video camera|content creator)\b/i],
  ['Public speaking', 'person microphone speaking', /\b(public speaking|talking to people|presentation|speaking on stage)\b/i],
  ['Books', 'person reading book', /\b(reading books?|old books?|book collection)\b/i],
  ['Workshop', 'classroom workshop teaching', /\b(workshop|teaching a class|classroom|seminar)\b/i],
  ['Film photography', 'person film camera', /\b(film photography|film camera|analog photography)\b/i],
  ['Baking', 'person baking bread', /\b(baking|bake bread|pastry)\b/i],
  ['Poker', 'people playing poker', /\b(poker|playing cards|card game)\b/i],
  ['Interview', 'two people interview', /\b(interviewing|job interview|interview|conversation)\b/i],
  ['Journal', 'person writing notebook', /\b(journal|journaling|write down|notebook)\b/i],
  ['Money', 'saving money', /\b(saving money|personal finance|budget|investing)\b/i],
  ['Office', 'modern office workspace', /\b(office|workplace|coworking)\b/i],
  ['Artificial intelligence', 'artificial intelligence technology computer', /\b(artificial intelligence|age of ai|ai tools?)\b/i],
];

async function download(url, destDir) {
  let res;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(10000) });
    if (res.status !== 429 || attempt === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
  }
  if (!res?.ok) throw new Error(`image download HTTP ${res?.status || 'unknown'}`);
  const ct = res.headers.get('content-type') || '';
  if (!ct.startsWith('image/') || ct.includes('svg')) throw new Error(`not a usable image (${ct})`);
  const ext = ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : ct.includes('gif') ? '.gif' : '.jpg';
  const file = path.join(destDir, `popup-${crypto.randomBytes(4).toString('hex')}${ext}`);
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
  return file;
}

async function wikipediaImage(query) {
  const url = 'https://en.wikipedia.org/w/api.php?action=query&format=json&redirects=1' +
    `&titles=${encodeURIComponent(query)}&prop=pageimages&pithumbsize=900`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  const pages = (await res.json())?.query?.pages;
  const page = pages && Object.values(pages).find((item) => !item.missing);
  return page?.thumbnail?.source || null;
}

async function openverseSearch(query, exact = true) {
  const searched = exact ? `"${query}"` : query;
  const url = 'https://api.openverse.org/v1/images/?' + new URLSearchParams({
    q: searched, category: 'photograph', page_size: '20', mature: 'false',
  });
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Openverse image search HTTP ${res.status}`);
  return (await res.json())?.results || [];
}

async function openverseImage(query) {
  let results = await openverseSearch(query, true);
  if (!results.length) results = await openverseSearch(query, false);
  const tokens = query.toLowerCase().split(/\W+/)
    .filter((word) => word.length > 3 && !['person', 'people', 'using', 'having'].includes(word));
  const unsuitable = /\b(painting|illustration|drawing|diagram|map|statue|sculpture|logo|icon|poster|coat of arms|dall.?e|hitler)\b/i;
  const choices = results.map((image, index) => {
    if (!image.thumbnail || image.mature) return null;
    const title = `${image.title || ''}`;
    const normalized = title.toLowerCase();
    const tags = (image.tags || []).map((tag) => `${tag.name || ''}`.toLowerCase());
    const relevance = tokens.reduce((score, token) => score +
      (normalized.includes(token) ? 3 : 0) + (tags.some((tag) => tag.includes(token)) ? 1 : 0), 0);
    const phrase = normalized.includes(query.toLowerCase()) ? 6 : 0;
    const portrait = image.height >= image.width ? 2 : 0;
    const penalty = unsuitable.test(title) ? 8 : 0;
    return { image, score: phrase + relevance + portrait - penalty - index * .03 };
  }).filter(Boolean).sort((a, b) => b.score - a.score);
  const match = choices[0];
  if (!match || match.score < 1) throw new Error(`No confident basic photo found for "${query}"`);
  return {
    imageUrl: match.image.thumbnail,
    source: 'openverse',
    sourceUrl: match.image.foreign_landing_url || match.image.detail_url,
    credit: match.image.attribution || 'Openly licensed image from Openverse',
  };
}

const ENTITY_SYSTEM = `Find visually useful named entities mentioned in a short-form video transcript.
Return only explicit people, companies, organizations, products, apps, places, or works.
Do not return generic concepts, pronouns, the speaker, or inferred entities.
Use the canonical English name. Keep at most 6 strong mentions. Segment indexes are zero-based.`;

async function detectWithClaude(segments) {
  const client = new Anthropic();
  const schema = {
    type: 'object',
    properties: {
      mentions: {
        type: 'array', maxItems: 6,
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            type: { type: 'string', enum: ['person', 'organization', 'product', 'place', 'work'] },
            segmentIndex: { type: 'integer' },
          },
          required: ['name', 'type', 'segmentIndex'], additionalProperties: false,
        },
      },
    },
    required: ['mentions'], additionalProperties: false,
  };
  const response = await client.messages.create({
    model: 'claude-haiku-4-5', max_tokens: 1000, system: ENTITY_SYSTEM,
    output_config: { format: { type: 'json_schema', schema } },
    messages: [{ role: 'user', content: segments.map((s, i) => `${i}: ${s.text}`).join('\n') }],
  });
  const text = response.content.find((block) => block.type === 'text')?.text || '{"mentions":[]}';
  return JSON.parse(text).mentions || [];
}

function detectLocally(segments) {
  const ignored = new Set(['I', 'The', 'This', 'That', 'It', 'We', 'You', 'He', 'She', 'They', 'My', 'But', 'And', 'So', 'AI']);
  const found = [];
  segments.forEach((segment, segmentIndex) => {
    const text = `${segment.text || ''}`;
    const lower = text.toLocaleLowerCase();
    KNOWN_ENTITIES.forEach(([name, type], alias) => {
      if (new RegExp(`\\b${alias.replace(/\s+/g, '\\s+')}\\b`, 'i').test(lower)) {
        found.push({ name, type, segmentIndex });
      }
    });
    const matches = text.matchAll(/\b(?:[A-Z][\w'-]+)(?:\s+[A-Z][\w'-]+){0,2}\b/g);
    for (const match of matches) {
      const name = match[0].trim();
      const normalizedName = name.toLocaleLowerCase();
      const atSentenceStart = match.index === 0 || /[.!?]\s*$/.test(text.slice(0, match.index));
      if (ignored.has(name) || normalizedName === 'the ai' || (atSentenceStart && !name.includes(' '))) continue;
      found.push({ name, type: name.includes(' ') ? 'person' : 'organization', segmentIndex });
    }
    const topic = TOPIC_RULES.find(([, , pattern]) => pattern.test(text));
    if (topic) found.push({ name: topic[0], query: topic[1], type: 'topic', segmentIndex });
  });
  return found;
}

export async function detectEntityMentions(segments) {
  let mentions = [];
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      mentions = await detectWithClaude(segments);
    } catch (err) {
      console.error('Claude entity detection failed, using local detection:', err.message);
    }
  }
  mentions.push(...detectLocally(segments));
  const seen = new Set();
  return mentions.filter((mention) => {
    const key = `${mention.name}`.trim().toLowerCase();
    if (!key || seen.has(key) || !segments[mention.segmentIndex]) return false;
    seen.add(key);
    return true;
  }).slice(0, 6);
}

function verifiedBrandIcon(query) {
  const domain = BRAND_DOMAINS.get(query.toLocaleLowerCase());
  return domain ? `https://www.google.com/s2/favicons?domain=${domain}&sz=256` : null;
}

function inferType(query, requestedType) {
  if (requestedType) return requestedType;
  const known = KNOWN_ENTITIES.get(query.toLocaleLowerCase());
  if (known) return known[1];
  return /^[A-Z][a-z'-]+(?:\s+[A-Z][a-z'-]+)+$/.test(query) ? 'person' : 'topic';
}

// Find and download a deliberate image for a transcript match.
export async function findEntityImage(query, destDir, options = {}) {
  const type = inferType(query, options.type);
  if (type === 'topic') {
    const result = await openverseImage(query);
    return { file: await download(result.imageUrl, destDir), ...result, imageUrl: undefined };
  }

  const wiki = await wikipediaImage(query).catch(() => null);
  if (wiki) {
    try {
      return { file: await download(wiki, destDir), source: 'wikipedia', sourceUrl: `https://en.wikipedia.org/wiki/${encodeURIComponent(query.replace(/\s+/g, '_'))}` };
    } catch { /* use an exact verified brand icon below */ }
  }

  if (type === 'organization' || type === 'product') {
    const icon = verifiedBrandIcon(query);
    if (icon) {
      return { file: await download(icon, destDir), source: 'brand-icon', credit: `${query} brand icon` };
    }
  }
  throw new Error(`No confident image found for "${query}"`);
}
