import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runFfmpeg, getVideoInfo } from './transcribe.js';

function toAssTime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec % 1) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

// '#RRGGBB' -> ASS '&H00BBGGRR'
function toAssColor(hex) {
  const safe = /^#[0-9a-f]{6}$/i.test(hex || '') ? hex : '#ffffff';
  const h = safe.replace('#', '');
  const r = h.slice(0, 2), g = h.slice(2, 4), b = h.slice(4, 6);
  return `&H00${b}${g}${r}`.toUpperCase();
}

function escapeAss(text) {
  return text.replace(/\\/g, '\\\\').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\n/g, '\\N');
}

const TITLE_FONTS = {
  'new-york': 'New York',
  georgia: 'Georgia',
  didot: 'Didot',
  baskerville: 'Baskerville',
  songti: 'Songti SC',
  clean: 'Helvetica Neue',
};

// The bundled libass has no CJK line-breaking, so wrap Chinese ourselves.
// CJK chars count as 1 unit, latin/punct as ~0.55. Lines are balanced so we
// never end up with a single orphan character on the last line.
function wrapCjk(text, maxUnits) {
  const unitOf = (ch) => (ch.charCodeAt(0) > 0x2e80 ? 1 : 0.55);
  const chars = [...text];
  const total = chars.reduce((sum, ch) => sum + unitOf(ch), 0);
  if (total <= maxUnits) return text;
  const lineCount = Math.ceil(total / maxUnits);
  const target = total / lineCount;

  const noBreakBefore = new Set('，。！？、：；…～,.!?;:)）]】」』"’”');
  const lines = [];
  let cur = '';
  let units = 0;
  for (let i = 0; i < chars.length; i++) {
    cur += chars[i];
    units += unitOf(chars[i]);
    const next = chars[i + 1];
    if (units >= target && lines.length < lineCount - 1 && !(next && noBreakBefore.has(next))) {
      lines.push(cur);
      cur = '';
      units = 0;
    }
  }
  if (cur) lines.push(cur);
  return lines.join('\n');
}

function wrapLatinBalanced(text, maxUnits) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const total = words.reduce((sum, word) => sum + word.length, 0) + words.length - 1;
  const lineCount = Math.max(1, Math.ceil(total / maxUnits));
  const target = total / lineCount;
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && candidate.length > target && lines.length < lineCount - 1) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.join('\n');
}

function splitTitleAccent(text, requestedAccent = '') {
  const trimmed = text.trim();
  if (!trimmed) return { main: '', accent: '' };
  const requested = requestedAccent.trim();
  if (requested) {
    const index = trimmed.toLocaleLowerCase().lastIndexOf(requested.toLocaleLowerCase());
    if (index >= 0) {
      return {
        main: `${trimmed.slice(0, index)}${trimmed.slice(index + requested.length)}`.replace(/\s+/g, ' ').trim(),
        accent: trimmed.slice(index, index + requested.length),
      };
    }
  }
  const words = trimmed.split(/\s+/);
  return { main: words.slice(0, -1).join(' '), accent: words.at(-1) };
}

// style: { fontSize, positionPct (0=bottom..100=top), color, outlineColor,
//          subtitleMode: 'none' | 'english' | 'chinese' | 'both',
//          title?: { zh, sizePct, topPct } }
export function buildAss(segments, style, width, height, duration, components = []) {
  const fontSize = Math.round((style.fontSize / 100) * height * 0.045) + 20; // ~20-65px on 1920h
  const marginV = Math.round((style.positionPct / 100) * height * 0.8) + Math.round(height * 0.05);
  const primary = toAssColor(style.color);
  const outline = toAssColor(style.outlineColor);
  const title = style.title?.zh?.trim() ? style.title : null;
  const titleStart = Math.max(0, Math.min(duration || 3600, Number(title?.start) || 0));
  const titleEnd = Math.max(titleStart + .05, Math.min(duration || 3600, Number(title?.end) || duration || 3600));
  // Title: the editorial preset scales from frame width, matching a 9:16 social hook.
  const titleFontSize = Math.round(width * (0.075 + ((title?.sizePct ?? 50) / 100) * 0.12));
  const classicTitleFontSize = Math.round(titleFontSize * 0.72);
  const accentTitleFontSize = Math.round(titleFontSize * 1.38);
  const titleMarginV = Math.round(((title?.topPct ?? 8) / 100) * height);
  const titleMarginH = Math.round(width * 0.032);
  const titleFont = TITLE_FONTS[title?.font] || TITLE_FONTS['new-york'];
  const titleAccentColor = toAssColor(title?.accentColor || '#a8ff4f');
  const captionAccentColor = titleAccentColor;
  const componentStyles = components.flatMap((component, index) => {
    const serif = component.type === 'opening-title' || component.type === 'end-card';
    const titleSize = Math.round(width * (component.type === 'end-card' ? .13 : serif ? .105 : .068));
    const copySize = Math.max(22, Math.round(titleSize * .42));
    const box = component.type === 'lower-third' || component.type === 'callout' || component.type === 'custom';
    const text = toAssColor(component.textColor);
    const accent = toAssColor(component.accentColor);
    const background = toAssColor(component.backgroundColor);
    const font = serif ? 'Didot' : 'Arial';
    const borderStyle = box ? 3 : 1;
    const boxPadding = box ? Math.max(7, Math.round(width * .014)) : 0;
    return [
      `Style: Component${index}Title,${font},${titleSize},${text},&H000000FF,${background},${background},${serif ? 0 : -1},0,0,0,100,100,-1,0,${borderStyle},${boxPadding},0,5,35,35,0,1`,
      `Style: Component${index}Copy,Arial,${copySize},${accent},&H000000FF,${background},${background},0,0,0,0,100,100,0,0,${borderStyle},${boxPadding},0,5,35,35,0,1`,
    ];
  }).join('\n');

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Zh,Hiragino Sans GB,${fontSize},${primary},&H000000FF,${outline},&H80000000,-1,0,0,0,100,100,0,0,1,${Math.max(2, Math.round(fontSize / 14))},1,2,40,40,${marginV},1
Style: En,Arial Black,${fontSize},${primary},&H000000FF,${outline},&H80000000,-1,0,0,0,100,100,-1,0,1,${Math.max(2, Math.round(fontSize / 14))},1,2,40,40,${marginV},1
Style: Title,${titleFont},${classicTitleFontSize},${primary},&H000000FF,${outline},&H80000000,-1,0,0,0,100,100,0,0,1,${Math.max(2, Math.round(classicTitleFontSize / 14))},1,8,40,40,${titleMarginV},1
Style: TitleEditorial,Snell Roundhand,${titleFontSize},&H00FFFFFF,&H000000FF,&H00000000,&H50000000,-1,0,0,0,100,100,-2,0,1,0,1,7,${titleMarginH},${titleMarginH},${titleMarginV},1
Style: TitleAccent,Snell Roundhand,${titleFontSize},&H00FFFFFF,&H000000FF,&H00000000,&H50000000,-1,0,0,0,100,100,-2,0,1,0,1,7,${titleMarginH},${titleMarginH},${titleMarginV},1
${componentStyles}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const maxUnits = Math.max(6, Math.floor((width * 0.88) / fontSize));
  const enFs = Math.round(fontSize * 0.5);
  const mode = style.subtitleMode || (style.showEnglish ? 'both' : 'chinese');
  const lines = [];
  const highlightedEnglishEvents = (text, startSec, endSec) => {
    const words = `${text || ''}`.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const wordDuration = Math.max(.04, (endSec - startSec) / words.length);
    const highlightBorder = Math.max(5, Math.round(fontSize * .12));
    return words.map((_, activeIndex) => {
      const eventStart = startSec + activeIndex * wordDuration;
      const eventEnd = activeIndex === words.length - 1 ? endSec : Math.min(endSec, eventStart + wordDuration);
      const rendered = words.map((word, index) => index === activeIndex
        ? `{\\c&H00000000&\\3c${captionAccentColor}\\bord${highlightBorder}\\shad0}${escapeAss(word)}{\\rEn}`
        : escapeAss(word)).join(' ');
      return `Dialogue: 0,${toAssTime(eventStart)},${toAssTime(eventEnd)},En,,0,0,0,,${rendered}`;
    });
  };
  const endCardRanges = components
    .filter((component) => component.enabled !== false && component.type === 'end-card')
    .map((component) => ({ start: Number(component.start) || 0, end: Number(component.end) || 0 }));
  const visibleSubtitlePieces = (start, end) => {
    let pieces = [{ start, end }];
    endCardRanges.forEach((range) => {
      pieces = pieces.flatMap((piece) => {
        if (range.end <= piece.start || range.start >= piece.end) return [piece];
        const result = [];
        if (range.start > piece.start) result.push({ start: piece.start, end: Math.min(range.start, piece.end) });
        if (range.end < piece.end) result.push({ start: Math.max(range.end, piece.start), end: piece.end });
        return result;
      });
    });
    return pieces.filter((piece) => piece.end - piece.start > .03);
  };
  if (title) {
    if (title.preset === 'editorial-lime') {
      const parts = splitTitleAccent(title.zh, title.accent);
      // Keep a screenshot-length hook in two balanced lines without orphaning a
      // short opening word in compact titles such as “four programs for”.
      const titleMaxUnits = 17;
      const wrappedMain = wrapLatinBalanced(parts.main, titleMaxUnits);
      const mainLines = wrappedMain ? wrappedMain.split('\n').length : 0;
      if (wrappedMain) {
        lines.push(`Dialogue: 1,${toAssTime(titleStart)},${toAssTime(titleEnd)},TitleEditorial,,0,0,${titleMarginV},,${escapeAss(wrappedMain)}`);
      }
      if (parts.accent) {
        const accentMarginV = titleMarginV + Math.round(mainLines * titleFontSize * 0.82);
        lines.push(`Dialogue: 1,${toAssTime(titleStart)},${toAssTime(titleEnd)},TitleAccent,,0,0,${accentMarginV},,${escapeAss(parts.accent)}`);
      }
    } else {
      const titleMaxUnits = Math.max(5, Math.floor((width * 0.88) / classicTitleFontSize));
      const text = escapeAss(wrapCjk(title.zh.trim(), titleMaxUnits));
      lines.push(`Dialogue: 1,${toAssTime(titleStart)},${toAssTime(titleEnd)},Title,,0,0,0,,${text}`);
    }
  }
  components.forEach((component, index) => {
    if (component.enabled === false || !component.title?.trim()) return;
    const start = Math.max(0, Number(component.start) || 0);
    const end = Math.max(start + .05, Number(component.end) || start + 3);
    const x = component.type === 'lower-third' ? Math.round(width * .09) : Math.round(width / 2);
    const yByPosition = { top: .18, center: .5, bottom: .78 };
    const y = Math.round(height * (yByPosition[component.position] ?? .5));
    const titleSize = Math.round(width * (component.type === 'end-card' ? .13 : (component.type === 'opening-title' ? .105 : .068)));
    const align = component.type === 'lower-third' ? 1 : 5;
    const animation = component.animation === 'pop'
      ? `\\fscx90\\fscy90\\t(0,260,\\fscx100\\fscy100)\\fad(120,180)`
      : component.animation === 'none' ? '' : `\\fad(250,250)`;
    const wrappedTitle = wrapLatinBalanced(component.title.trim(), component.type === 'lower-third' ? 24 : 18);
    const titleText = escapeAss(wrappedTitle);
    lines.push(`Dialogue: 3,${toAssTime(start)},${toAssTime(end)},Component${index}Title,,0,0,0,,{\\an${align}\\pos(${x},${y})${animation}}${titleText}`);
    if (component.subtitle?.trim()) {
      const titleLines = Math.max(1, wrappedTitle.split('\n').length);
      const copyY = y + Math.round(titleSize * (component.type === 'end-card' ? titleLines * .62 : .78));
      lines.push(`Dialogue: 3,${toAssTime(start)},${toAssTime(end)},Component${index}Copy,,0,0,0,,{\\an${align}\\pos(${x},${copyY})${animation}}${escapeAss(component.subtitle.trim())}`);
    }
  });
  for (const seg of segments) {
    if (mode === 'none') break;
    if (seg.sourceText != null && !seg.text?.trim()) continue;
    const pieces = visibleSubtitlePieces(seg.start, seg.end);
    for (const piece of pieces) {
      const start = toAssTime(piece.start);
      const end = toAssTime(piece.end);
      if (mode === 'english') {
        if (seg.text?.trim()) {
          lines.push(...highlightedEnglishEvents(seg.text.trim(), piece.start, piece.end));
        }
        continue;
      }
      if (!seg.zh?.trim()) {
        if (mode === 'both' && seg.text?.trim()) {
          lines.push(`Dialogue: 0,${start},${end},En,,0,0,0,,${escapeAss(seg.text.trim())}`);
        }
        continue;
      }
      // Chinese + optional smaller English stacked in one event so they never overlap
      let text = escapeAss(wrapCjk(seg.zh.trim(), maxUnits));
      if (mode === 'both' && seg.text?.trim()) {
        text += `\\N{\\fs${enFs}\\b0}${escapeAss(seg.text.trim())}`;
      }
      lines.push(`Dialogue: 0,${start},${end},Zh,,0,0,0,,${text}`);
    }
  }
  return header + lines.join('\n') + '\n';
}

function normalizeWord(word) {
  return word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
}

function retainedWordRuns(segment) {
  const sourceWords = `${segment.sourceText ?? segment.text ?? ''}`.trim().split(/\s+/).filter(Boolean);
  const editedWords = `${segment.text ?? ''}`.trim().split(/\s+/).filter(Boolean);
  if (!sourceWords.length || !editedWords.length) return [];

  const kept = [];
  let cursor = 0;
  for (const editedWord of editedWords) {
    const target = normalizeWord(editedWord);
    let match = -1;
    for (let i = cursor; i < sourceWords.length; i++) {
      if (normalizeWord(sourceWords[i]) === target) { match = i; break; }
    }
    // If text was rewritten instead of deleted, retain the original timing.
    if (match < 0) return [{ startIndex: 0, endIndex: sourceWords.length - 1, sourceCount: sourceWords.length }];
    kept.push(match);
    cursor = match + 1;
  }

  const runs = [];
  for (const index of kept) {
    const previous = runs[runs.length - 1];
    if (previous && index === previous.endIndex + 1) previous.endIndex = index;
    else runs.push({ startIndex: index, endIndex: index, sourceCount: sourceWords.length });
  }
  return runs;
}

function retainedRunBounds(segment, run) {
  const timedWords = Array.isArray(segment.words) && segment.words.length === run.sourceCount
    ? segment.words
    : null;
  if (timedWords) {
    const start = Number(timedWords[run.startIndex]?.start);
    const end = Number(timedWords[run.endIndex]?.end);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) return { start, end };
  }
  const duration = Math.max(0.01, segment.end - segment.start);
  return {
    start: segment.start + duration * (run.startIndex / run.sourceCount),
    end: segment.start + duration * ((run.endIndex + 1) / run.sourceCount),
  };
}

export function captionSegmentsForEdits(segments) {
  return segments.flatMap((segment) => {
    const sourceText = `${segment.sourceText ?? segment.text ?? ''}`.trim();
    const editedText = `${segment.text ?? ''}`.trim();
    if (editedText === sourceText) return [segment];
    if (!editedText) return [];
    const sourceWords = sourceText.split(/\s+/).filter(Boolean);
    return retainedWordRuns(segment).map((run) => ({
      ...segment,
      ...retainedRunBounds(segment, run),
      text: sourceWords.slice(run.startIndex, run.endIndex + 1).join(' '),
      zh: '',
    }));
  });
}

function subtractSilences(intervals, silences, padding) {
  let result = intervals;
  for (const silence of silences) {
    const cutStart = Number(silence.start) + padding;
    const cutEnd = Number(silence.end) - padding;
    if (!Number.isFinite(cutStart) || !Number.isFinite(cutEnd) || cutEnd <= cutStart) continue;
    result = result.flatMap((interval) => {
      if (cutEnd <= interval.start || cutStart >= interval.end) return [interval];
      const pieces = [];
      if (cutStart > interval.start) pieces.push({ start: interval.start, end: Math.min(cutStart, interval.end) });
      if (cutEnd < interval.end) pieces.push({ start: Math.max(cutEnd, interval.start), end: interval.end });
      return pieces.filter((piece) => piece.end - piece.start > 0.01);
    });
  }
  return result;
}

export function buildTimelinePlan(segments, duration, {
  removePauses = false, threshold = 0.65, padding = 0.08, silences = [],
} = {}) {
  if (!segments.length) return null;
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const sourceDuration = duration || sorted[sorted.length - 1].end;
  const pieces = [];

  sorted.forEach((segment, segmentIndex) => {
    const runs = retainedWordRuns(segment);
    runs.forEach((run, runIndex) => {
      const previous = pieces[pieces.length - 1];
      const cutBefore = Boolean(previous) && (
        runIndex > 0 ||
        segmentIndex > previous.segmentIndex + 1 ||
        run.startIndex > 0 ||
        previous.endIndex < previous.sourceCount - 1
      );
      pieces.push({
        ...run,
        segmentIndex,
        cutBefore,
        ...retainedRunBounds(segment, run),
      });
    });
  });
  if (!pieces.length) return {
    intervals: [], outputDuration: 0, removedSeconds: sourceDuration,
    mapTime: () => 0, overlaps: () => false,
  };

  let intervals = [];
  let intervalStart = Math.max(0, pieces[0].start - padding);
  let speechEnd = pieces[0].end;
  for (const piece of pieces.slice(1)) {
    const shouldCut = piece.cutBefore || (removePauses && piece.start - speechEnd > threshold);
    if (shouldCut) {
      const intervalEnd = Math.min(sourceDuration, speechEnd + padding);
      if (intervalEnd > intervalStart) intervals.push({ start: intervalStart, end: intervalEnd });
      intervalStart = Math.max(intervalEnd, piece.start - padding);
    }
    speechEnd = Math.max(speechEnd, piece.end);
  }
  const finalEnd = Math.min(sourceDuration, speechEnd + padding);
  if (finalEnd > intervalStart) intervals.push({ start: intervalStart, end: finalEnd });
  if (removePauses && silences.length) intervals = subtractSilences(intervals, silences, padding);

  let outputDuration = 0;
  for (const interval of intervals) {
    interval.outputStart = outputDuration;
    outputDuration += interval.end - interval.start;
    interval.outputEnd = outputDuration;
  }
  const mapTime = (time) => {
    for (const interval of intervals) {
      if (time <= interval.end) {
        const clamped = Math.max(interval.start, Math.min(time, interval.end));
        return interval.outputStart + clamped - interval.start;
      }
    }
    return outputDuration;
  };
  const overlaps = (start, end) => intervals.some((interval) => end > interval.start && start < interval.end);
  return { intervals, outputDuration, removedSeconds: Math.max(0, sourceDuration - outputDuration), mapTime, overlaps };
}

export function buildPausePlan(segments, duration, options = {}) {
  return buildTimelinePlan(segments, duration, { ...options, removePauses: true });
}

function retimeItems(items, plan, { dropRemoved = false } = {}) {
  if (!plan) return items;
  return items.filter((item) => !dropRemoved || plan.overlaps(item.start, item.end)).map((item) => {
    const start = plan.mapTime(item.start);
    const end = plan.mapTime(item.end);
    return { ...item, start, end: Math.max(start + 0.05, end) };
  });
}

export async function burnSubtitles(
  videoPath, segments, style, workDir, images = [], emojis = [], silences = [], components = [],
) {
  const { width, height, duration, hasAudio } = await getVideoInfo(videoPath);
  const hasTranscriptEdits = segments.some((segment) =>
    segment.sourceText != null && `${segment.text ?? ''}`.trim() !== `${segment.sourceText}`.trim()
  );
  const timelinePlan = style.removePauses || hasTranscriptEdits
    ? buildTimelinePlan(segments, duration, { removePauses: style.removePauses, silences })
    : null;
  if (timelinePlan && timelinePlan.intervals.length === 0) {
    throw new Error('Keep at least one word in the transcript before exporting.');
  }
  const renderSegments = retimeItems(captionSegmentsForEdits(segments), timelinePlan);
  const renderDuration = timelinePlan?.outputDuration || duration;
  const renderStyle = {
    ...style,
    title: style.title ? {
      ...style.title,
      start: timelinePlan ? timelinePlan.mapTime(Number(style.title.start) || 0) : Number(style.title.start) || 0,
      end: timelinePlan ? timelinePlan.mapTime(Number(style.title.end) || duration) : Number(style.title.end) || duration,
    } : style.title,
  };
  const activeComponents = retimeItems(
    components.filter((component) => component.enabled !== false && component.title?.trim()),
    timelinePlan,
    { dropRemoved: true },
  );
  const assPath = path.join(workDir, 'subs.ass');
  await writeFile(assPath, buildAss(renderSegments, renderStyle, width, height, renderDuration, activeComponents), 'utf8');

  const outPath = path.join(workDir, 'output.mp4');
  const activeImages = retimeItems(
    images.filter((image) => image.enabled !== false && image.file),
    timelinePlan,
    { dropRemoved: true },
  );
  const activeEmojis = retimeItems(
    emojis.filter((emoji) => emoji.enabled !== false && emoji.file),
    timelinePlan,
    { dropRemoved: true },
  );
  const args = ['-i', videoPath];
  activeImages.forEach((image) => args.push('-loop', '1', '-i', image.file));
  activeEmojis.forEach((emoji) => args.push('-loop', '1', '-i', emoji.file));

  const filters = [];
  let videoLabel = '0:v';
  let audioLabel = null;
  if (timelinePlan) {
    const videoCuts = [];
    const audioCuts = [];
    timelinePlan.intervals.forEach((interval, i) => {
      const start = interval.start.toFixed(3);
      const end = interval.end.toFixed(3);
      filters.push(`[0:v]trim=start=${start}:end=${end},setpts=PTS-STARTPTS[vcut${i}]`);
      videoCuts.push(`[vcut${i}]`);
      if (hasAudio) {
        filters.push(`[0:a]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS[acut${i}]`);
        audioCuts.push(`[acut${i}]`);
      }
    });
    if (timelinePlan.intervals.length === 1) {
      videoLabel = 'vcut0';
      if (hasAudio) audioLabel = 'acut0';
    } else if (hasAudio) {
      filters.push(`${timelinePlan.intervals.map((_, i) => `[vcut${i}][acut${i}]`).join('')}concat=n=${timelinePlan.intervals.length}:v=1:a=1[basev][basea]`);
      videoLabel = 'basev';
      audioLabel = 'basea';
    } else {
      filters.push(`${videoCuts.join('')}concat=n=${timelinePlan.intervals.length}:v=1:a=0[basev]`);
      videoLabel = 'basev';
    }
  }

  // Normalize each portrait/logo to a square card and show it only near the
  // spoken mention. Render subtitles last so they always remain legible.
  const cardSize = Math.max(120, Math.round(width * 0.3));
  activeImages.forEach((image, i) => {
    const imageLabel = `img${i}`;
    const nextVideo = `v${i}`;
    filters.push(`[${i + 1}:v]scale=${cardSize}:${cardSize}:force_original_aspect_ratio=increase,crop=${cardSize}:${cardSize},format=rgba[${imageLabel}]`);
    const x = Math.round((width - cardSize) / 2);
    const y = Math.round(height * 0.12);
    filters.push(`[${videoLabel}][${imageLabel}]overlay=${x}:${y}:enable='between(t,${Number(image.start).toFixed(2)},${Number(image.end).toFixed(2)})':shortest=1[${nextVideo}]`);
    videoLabel = nextVideo;
  });
  const emojiSize = Math.max(100, Math.round(width * 0.24));
  activeEmojis.forEach((emoji, i) => {
    const emojiLabel = `emoji${i}`;
    const nextVideo = `ve${i}`;
    const inputIndex = 1 + activeImages.length + i;
    filters.push(`[${inputIndex}:v]scale=${emojiSize}:${emojiSize}:force_original_aspect_ratio=decrease,format=rgba[${emojiLabel}]`);
    const x = Math.round((width - emojiSize) / 2);
    const y = Math.round(height * 0.14);
    filters.push(`[${videoLabel}][${emojiLabel}]overlay=${x}:${y}:enable='between(t,${Number(emoji.start).toFixed(2)},${Number(emoji.end).toFixed(2)})':shortest=1[${nextVideo}]`);
    videoLabel = nextVideo;
  });
  activeComponents.filter((component) => component.type === 'end-card').forEach((component, i) => {
    const nextVideo = `vc${i}`;
    const background = /^#[0-9a-f]{6}$/i.test(component.backgroundColor || '')
      ? `0x${component.backgroundColor.slice(1)}`
      : '0x201f1b';
    filters.push(`[${videoLabel}]drawbox=x=0:y=0:w=iw:h=ih:color=${background}:t=fill:enable='between(t,${Number(component.start).toFixed(2)},${Number(component.end).toFixed(2)})'[${nextVideo}]`);
    videoLabel = nextVideo;
  });
  filters.push(`[${videoLabel}]ass=${assPath}:fontsdir=/System/Library/Fonts[outv]`);
  args.push('-filter_complex', filters.join(';'), '-map', '[outv]');
  if (audioLabel) args.push('-map', `[${audioLabel}]`);
  else args.push('-map', '0:a?');
  args.push(
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', timelinePlan ? 'aac' : 'copy', '-t', renderDuration.toFixed(3),
    '-shortest', '-movflags', '+faststart', outPath,
  );
  await runFfmpeg(args);
  return outPath;
}
