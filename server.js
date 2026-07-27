import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { detectSilences, splitSegmentsByWords, transcribe } from './lib/transcribe.js';
import { translateSegments, translateText } from './lib/translate.js';
import { burnSubtitles } from './lib/burn.js';
import { detectEntityMentions, findEntityImage } from './lib/images.js';
import { generateTitleFromTranscript } from './lib/title.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 4310;
const WORK_ROOT = path.join(os.tmpdir(), 'zimu');
await mkdir(WORK_ROOT, { recursive: true });
const PROFILE_ROOT = process.env.VERCEL
  ? path.join(os.tmpdir(), 'narra-profile')
  : path.join(__dirname, '.narra-data');
const COMPONENT_LIBRARY_FILE = path.join(PROFILE_ROOT, 'component-library.json');
await mkdir(PROFILE_ROOT, { recursive: true });

const jobs = new Map(); // id -> { dir, videoPath, status, detail, segments, engine, outputPath, error }

const upload = multer({
  storage: multer.diskStorage({
    destination: async (req, file, cb) => {
      const id = crypto.randomBytes(6).toString('hex');
      const dir = path.join(WORK_ROOT, id);
      await mkdir(dir, { recursive: true });
      req.jobId = id;
      cb(null, dir);
    },
    filename: (req, file, cb) => cb(null, 'input' + (path.extname(file.originalname) || '.mp4')),
  }),
  limits: { fileSize: 500 * 1024 * 1024 },
});

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use('/icons', express.static(path.join(__dirname, 'node_modules/@phosphor-icons/web/src')));
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/upload', upload.single('video'), (req, res) => {
  const id = req.jobId;
  const projectName = path.basename(req.file.originalname, path.extname(req.file.originalname))
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const job = { dir: path.dirname(req.file.path), videoPath: req.file.path, projectName, status: 'uploaded', detail: '' };
  jobs.set(id, job);
  processJob(id).catch((err) => {
    job.status = 'error';
    job.error = err.message;
    console.error(`job ${id} failed:`, err);
  });
  res.json({ jobId: id });
});

async function processJob(id) {
  const job = jobs.get(id);
  const onProgress = (detail) => { job.detail = detail; };

  job.status = 'transcribing';
  const [rawSegments, silences] = await Promise.all([
    transcribe(job.videoPath, job.dir, { onProgress }),
    detectSilences(job.videoPath),
  ]);
  if (rawSegments.length === 0) throw new Error('No speech detected in the video.');
  const segments = splitSegmentsByWords(rawSegments, 6);

  job.status = 'translating';
  const { engine, translations } = await translateSegments(segments.map((s) => s.text), { onProgress });
  job.segments = segments.map((s, i) => ({ ...s, sourceText: s.text, zh: translations[i] || '' }));
  job.silences = silences;
  job.engine = engine;
  job.status = 'finding-images';
  job.detail = 'finding simple photos, portraits, and verified logos';
  job.images = await buildAutomaticImages(job.segments, job.dir, onProgress);
  job.status = 'drafting-title';
  job.detail = 'drafting a title suggestion';
  try {
    job.generatedTitle = await generateTitleFromTranscript(job.segments);
  } catch (err) {
    console.warn('Auto title generation warning:', err.message);
  }
  job.status = 'ready';
  job.detail = '';
}

async function buildAutomaticImages(segments, dir, onProgress, existing = []) {
  const mentions = await detectEntityMentions(segments);
  const images = [];
  for (let i = 0; i < mentions.length; i++) {
    const mention = mentions[i];
    onProgress(`finding image ${i + 1}/${mentions.length}: ${mention.name}`);
    try {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      const cached = existing.find((image) => image.type !== 'manual' && image.file &&
        image.label?.toLocaleLowerCase() === mention.name.toLocaleLowerCase());
      const result = cached ? {
        file: cached.file,
        source: cached.source,
        sourceUrl: cached.sourceUrl,
        credit: cached.credit,
      } : await findEntityImage(mention.query || mention.name, dir, { type: mention.type });
      const segment = segments[mention.segmentIndex];
      images.push({
        id: cached?.id || crypto.randomBytes(5).toString('hex'),
        label: mention.name,
        type: mention.type,
        start: Math.max(0, segment.start - 0.25),
        end: Math.max(segment.end, segment.start + 3.5),
        enabled: true,
        ...result,
      });
    } catch (err) {
      console.warn(`No usable image for ${mention.name}:`, err.message);
    }
  }
  return images;
}

function publicImage(jobId, image) {
  const { file, ...safe } = image;
  return { ...safe, url: `/api/image/${jobId}/${image.id}` };
}

function publicEmoji(emoji) {
  const { file, ...safe } = emoji;
  return safe;
}

const COMPONENT_TYPES = new Set(['opening-title', 'lower-third', 'callout', 'end-card', 'custom']);
const COMPONENT_POSITIONS = new Set(['top', 'center', 'bottom']);
const COMPONENT_ANIMATIONS = new Set(['fade', 'pop', 'none']);
function normalizeComponents(items) {
  return (Array.isArray(items) ? items : []).slice(0, 40).map((item, index) => {
    const start = Math.max(0, Number(item?.start) || 0);
    return {
      id: `${item?.id || `component-${index}`}`.slice(0, 80),
      type: COMPONENT_TYPES.has(item?.type) ? item.type : 'callout',
      enabled: item?.enabled !== false,
      title: `${item?.title || ''}`.slice(0, 100),
      subtitle: `${item?.subtitle || ''}`.slice(0, 140),
      start,
      end: Math.max(start + .1, Number(item?.end) || start + 3),
      position: COMPONENT_POSITIONS.has(item?.position) ? item.position : 'center',
      animation: COMPONENT_ANIMATIONS.has(item?.animation) ? item.animation : 'fade',
      textColor: /^#[0-9a-f]{6}$/i.test(item?.textColor || '') ? item.textColor : '#ffffff',
      accentColor: /^#[0-9a-f]{6}$/i.test(item?.accentColor || '') ? item.accentColor : '#d84f3d',
      backgroundColor: /^#[0-9a-f]{6}$/i.test(item?.backgroundColor || '') ? item.backgroundColor : '#201f1b',
    };
  }).filter((item) => item.title.trim());
}

async function readComponentLibrary() {
  try {
    const stored = JSON.parse(await readFile(COMPONENT_LIBRARY_FILE, 'utf8'));
    return Array.isArray(stored) ? stored : [];
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
    throw error;
  }
}

async function writeComponentLibrary(items) {
  const temporary = `${COMPONENT_LIBRARY_FILE}.tmp`;
  await writeFile(temporary, `${JSON.stringify(items, null, 2)}\n`);
  await rename(temporary, COMPONENT_LIBRARY_FILE);
}

function normalizeLibraryItem(input, existingId) {
  const component = normalizeComponents([{ ...input?.component, id: 'template' }])[0];
  if (!component) return null;
  return {
    id: existingId || crypto.randomBytes(8).toString('hex'),
    name: `${input?.name || component.title || 'Saved component'}`.trim().slice(0, 60),
    component: {
      ...component,
      id: undefined,
      start: undefined,
      end: undefined,
      duration: Math.min(30, Math.max(.5, Number(input?.component?.end) - Number(input?.component?.start) || 3)),
    },
    updatedAt: new Date().toISOString(),
  };
}

app.get('/api/component-library', async (req, res) => {
  try {
    res.json({ items: await readComponentLibrary(), storage: 'local-profile' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/component-library', async (req, res) => {
  try {
    const library = await readComponentLibrary();
    if (library.length >= 100) return res.status(400).json({ error: 'Your component library is full.' });
    const item = normalizeLibraryItem(req.body);
    if (!item) return res.status(400).json({ error: 'Add a title before saving this component.' });
    library.unshift(item);
    await writeComponentLibrary(library);
    res.status(201).json(item);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/component-library/:id', async (req, res) => {
  try {
    const library = await readComponentLibrary();
    const next = library.filter((item) => item.id !== req.params.id);
    if (next.length === library.length) return res.status(404).json({ error: 'Saved component not found.' });
    await writeComponentLibrary(next);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'unknown job' });
  res.json({
    status: job.status,
    detail: job.detail,
    engine: job.engine,
    projectName: job.projectName,
    segments: job.status === 'ready' || job.status === 'done' ? job.segments : undefined,
    silences: job.status === 'ready' || job.status === 'done' ? (job.silences || []) : undefined,
    images: job.status === 'ready' || job.status === 'done'
      ? (job.images || []).map((image) => publicImage(req.params.id, image))
      : undefined,
    emojis: job.status === 'ready' || job.status === 'done'
      ? (job.emojis || []).map(publicEmoji)
      : undefined,
    components: job.status === 'ready' || job.status === 'done' ? (job.components || []) : undefined,
    generatedTitle: job.status === 'ready' || job.status === 'done' ? job.generatedTitle : undefined,
    error: job.error,
  });
});

app.get('/api/video/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();
  res.sendFile(job.videoPath);
});

app.get('/api/image/:jobId/:imageId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  const image = job?.images?.find((item) => item.id === req.params.imageId);
  if (!image) return res.status(404).end();
  res.sendFile(image.file);
});

app.post('/api/images/:id', async (req, res) => {
  const job = jobs.get(req.params.id);
  const query = `${req.body?.query || ''}`.trim();
  if (!job || !query) return res.status(400).json({ error: 'job and image name are required' });
  try {
    const result = await findEntityImage(query, job.dir);
    const start = Math.max(0, Number(req.body?.start) || 0);
    const image = {
      id: crypto.randomBytes(5).toString('hex'),
      label: query,
      type: 'manual',
      start,
      end: Math.max(start + 2.5, Number(req.body?.end) || start + 3.5),
      enabled: true,
      ...result,
    };
    job.images ||= [];
    job.images.push(image);
    res.json(publicImage(req.params.id, image));
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

app.post('/api/images/:id/auto', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'unknown job' });
  const incoming = Array.isArray(req.body?.segments) ? req.body.segments : job.segments;
  const segments = (incoming || []).slice(0, 200).map((segment, index) => {
    const stored = job.segments?.[index] || {};
    return {
      ...stored,
      text: `${segment?.text || ''}`.slice(0, 1200),
      start: Number.isFinite(Number(segment?.start)) ? Number(segment.start) : Number(stored.start) || 0,
      end: Number.isFinite(Number(segment?.end)) ? Number(segment.end) : Number(stored.end) || 0,
    };
  }).filter((segment) => segment.text.trim());
  if (!segments.length) return res.status(400).json({ error: 'Keep some transcript text before finding visuals.' });
  try {
    const automatic = await buildAutomaticImages(segments, job.dir, () => {}, job.images || []);
    const manual = (job.images || []).filter((image) => image.type === 'manual');
    job.images = [...automatic, ...manual];
    res.json({ images: job.images.map((image) => publicImage(req.params.id, image)) });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Could not find matching visuals.' });
  }
});

app.post('/api/emojis/:id', async (req, res) => {
  const job = jobs.get(req.params.id);
  const emoji = `${req.body?.emoji || ''}`.trim();
  const match = `${req.body?.pngData || ''}`.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
  if (!job || !emoji || emoji.length > 32 || !match) {
    return res.status(400).json({ error: 'a valid emoji is required' });
  }
  const png = Buffer.from(match[1], 'base64');
  if (!png.length || png.length > 1024 * 1024) return res.status(400).json({ error: 'emoji image is too large' });
  const id = crypto.randomBytes(5).toString('hex');
  const file = path.join(job.dir, `emoji-${id}.png`);
  await writeFile(file, png);
  const start = Math.max(0, Number(req.body?.start) || 0);
  const item = {
    id,
    emoji,
    file,
    start,
    end: Math.max(start + 0.5, Number(req.body?.end) || start + 2.5),
    enabled: true,
  };
  job.emojis ||= [];
  job.emojis.push(item);
  res.json(publicEmoji(item));
});

app.post('/api/export/:id', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'unknown job' });
  try {
    const { segments, style, images = [], emojis = [], components = [] } = req.body;
    const componentSettings = normalizeComponents(components);
    job.segments = segments;
    job.components = componentSettings;
    const imageSettings = images.map((incoming) => {
      const stored = job.images?.find((item) => item.id === incoming.id);
      if (!stored) return null;
      return {
        ...stored,
        start: Number.isFinite(Number(incoming.start)) ? Number(incoming.start) : stored.start,
        end: Number.isFinite(Number(incoming.end)) ? Number(incoming.end) : stored.end,
        enabled: incoming.enabled !== false,
      };
    }).filter(Boolean);
    const emojiSettings = emojis.map((incoming) => {
      const stored = job.emojis?.find((item) => item.id === incoming.id);
      if (!stored) return null;
      return {
        ...stored,
        start: Number.isFinite(Number(incoming.start)) ? Number(incoming.start) : stored.start,
        end: Number.isFinite(Number(incoming.end)) ? Number(incoming.end) : stored.end,
        enabled: incoming.enabled !== false,
      };
    }).filter(Boolean);
    job.status = 'exporting';
    job.detail = style?.subtitleMode === 'none' ? 'rendering images and edits' : 'burning subtitles and images';
    job.outputPath = await burnSubtitles(
      job.videoPath, segments, style, job.dir, imageSettings, emojiSettings, job.silences || [], componentSettings,
    );
    job.status = 'done';
    job.detail = '';
    res.json({ ok: true });
  } catch (err) {
    job.status = 'ready';
    console.error(`export ${req.params.id} failed:`, err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/download/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job?.outputPath) return res.status(404).end();
  res.download(job.outputPath, 'narra-edited-video.mp4');
});

app.post('/api/translate-text', async (req, res) => {
  const text = (req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'no text' });
  try {
    res.json(await translateText(text));
  } catch (err) {
    console.error('translate-text failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/generate-title/:id?', async (req, res) => {
  try {
    let segments = req.body?.segments;
    if (!segments && req.params?.id) {
      const job = jobs.get(req.params.id);
      segments = job?.segments;
    }
    if (!segments || !segments.length) {
      return res.status(400).json({ error: 'No transcript segments available.' });
    }
    const result = await generateTitleFromTranscript(segments);
    if (req.params?.id) {
      const job = jobs.get(req.params.id);
      if (job) job.generatedTitle = result;
    }
    res.json(result);
  } catch (err) {
    console.error('generate-title failed:', err);
    res.status(500).json({ error: err.message || 'Could not generate title.' });
  }
});

app.get('/api/config', (req, res) => {
  res.json({
    hasClaudeKey: Boolean(process.env.ANTHROPIC_API_KEY),
    imageProvider: 'Openverse',
  });
});

function getLanIp() {
  const interfaces = Object.values(os.networkInterfaces()).flat();
  const candidate = interfaces.find((iface) => iface && iface.family === 'IPv4' && !iface.internal);
  return candidate?.address || null;
}

app.get('/api/lan-info', async (req, res) => {
  const ip = getLanIp();
  if (!ip) return res.json({ url: null, qr: null });
  const url = `http://${ip}:${PORT}`;
  try {
    const qr = await QRCode.toDataURL(url, { margin: 1, width: 220 });
    res.json({ url, qr });
  } catch (error) {
    res.json({ url, qr: null });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanIp();
  console.log(`Narra running at http://localhost:${PORT}`);
  if (lanIp) console.log(`On your phone (same Wi-Fi): http://${lanIp}:${PORT}`);
  console.log(process.env.ANTHROPIC_API_KEY ? 'Translation: Claude (API key found)' : 'Translation: free endpoint (add ANTHROPIC_API_KEY to .env for better quality)');
  console.log('Topic photos: Openverse (no API key required)');
});
