import { applyParagraphDeletionToSegments } from './transcript-edits.js';
import { buildTimelinePlan, playableSourceTime, retainedRunBounds, retainedWordRuns } from './timeline.js';

const $ = (id) => document.getElementById(id);

let jobId = null;
let segments = [];
let images = [];
let emojis = [];
let components = [];
let savedComponents = [];
let silences = [];
let timelinePlan = null;
let selectedComponentId = null;
let titleTiming = { start: 0, end: null };
let referenceObjectUrl = null;
let referenceSelectedColor = '#a8ff4f';
let selectedOverlayKey = null; // 'title' | 'subtitle' | null — which preview overlay is selected for drag-resize
let generatedTitle = null;

const TITLE_FONT_PREVIEW = {
  'new-york': '"New York", "Iowan Old Style", Georgia, serif',
  georgia: 'Georgia, "Times New Roman", serif',
  didot: 'Didot, "Bodoni 72", Georgia, serif',
  baskerville: 'Baskerville, "Palatino Linotype", Georgia, serif',
  songti: '"Songti SC", "STSong", Georgia, serif',
  clean: '"Helvetica Neue", Helvetica, Arial, sans-serif',
};

// ---------- appearance ----------
function setTheme(theme) {
  const resolved = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = resolved;
  localStorage.setItem('narra-theme', resolved);
  const button = $('themeToggle');
  const nextTheme = resolved === 'light' ? 'dark' : 'light';
  button.innerHTML = `<i class="ph ph-${resolved === 'light' ? 'moon' : 'sun'}"></i>`;
  button.ariaLabel = `Switch to ${nextTheme} mode`;
  button.title = `Switch to ${nextTheme} mode`;
}

const savedTheme = localStorage.getItem('narra-theme') || localStorage.getItem('zimu-theme');
setTheme(savedTheme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
$('themeToggle').addEventListener('click', () => {
  setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
});

// ---------- setup ----------
fetch('/api/config').then((r) => r.json()).then((c) => {
  $('engineNote').textContent = 'Basic topic photos use Openverse — no API key required.';
});

fetch('/api/lan-info').then((r) => r.json()).then(({ url, qr }) => {
  if (!url || !qr) return;
  $('phoneQr').src = qr;
  $('phoneLanUrl').textContent = url;
  $('phoneContinue').hidden = false;
  $('copyLanLink').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url);
      $('copyLanLink').textContent = 'Copied';
      setTimeout(() => { $('copyLanLink').textContent = 'Copy link'; }, 1500);
    } catch {
      showError('Could not copy — copy the link manually.');
    }
  });
}).catch(() => {});

// ---------- step 1: upload ----------
const dropZone = $('dropZone');
dropZone.addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => e.target.files[0] && startUpload(e.target.files[0]));
['dragover', 'dragenter'].forEach((ev) =>
  dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add('dragover'); })
);
['dragleave', 'drop'].forEach((ev) =>
  dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.remove('dragover'); })
);
dropZone.addEventListener('drop', (e) => {
  const file = e.dataTransfer.files[0];
  if (file) startUpload(file);
});

async function startUpload(file) {
  show('progress');
  $('progressStage').textContent = 'Uploading…';
  const form = new FormData();
  form.append('video', file);
  try {
    const res = await fetch('/api/upload', { method: 'POST', body: form });
    if (!res.ok) throw new Error('upload failed');
    jobId = (await res.json()).jobId;
    history.replaceState(null, '', `?job=${jobId}`);
    pollStatus();
  } catch (err) {
    showError(err.message);
    show('drop');
  }
}

const STAGE_LABELS = {
  transcribing: 'Transcribing your video…',
  translating: 'Translating subtitles…',
  'finding-images': 'Finding relevant images…',
  'drafting-title': 'Drafting a title suggestion…',
};

async function pollStatus() {
  try {
    const res = await fetch(`/api/status/${jobId}`);
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 404) {
        jobId = null;
        history.replaceState(null, '', location.pathname);
        show('drop');
        showError('This local project expired when the app restarted. Please upload the video again.');
        return;
      }
      throw new Error(data.error || 'Could not restore this project.');
    }
    if (data.status === 'error') {
      throw new Error(data.error || 'Video processing failed.');
    }
    if (data.status === 'ready' || data.status === 'done') {
      $('projectName').textContent = data.projectName || 'Untitled story';
      segments = data.segments.map((segment) => ({
        ...segment,
        sourceText: segment.sourceText ?? segment.text,
      }));
      images = data.images || [];
      emojis = data.emojis || [];
      components = data.components || [];
      silences = data.silences || [];
      generatedTitle = data.generatedTitle || null;
      openEditor();
      return;
    }
    $('progressStage').textContent = STAGE_LABELS[data.status] || data.status;
    $('progressDetail').textContent = data.detail || '';
    setTimeout(pollStatus, 800);
  } catch (error) {
    show('drop');
    showError(error.message || 'Could not restore this project.');
  }
}

// ---------- step 3: editor ----------
const video = $('previewVideo');

function openEditor() {
  show('editor');
  setMobileTab('words');
  video.src = `/api/video/${jobId}`;
  if (generatedTitle?.title && !$('titleZh').value.trim()) {
    $('titleZh').value = generatedTitle.title;
    $('titleAccent').value = generatedTitle.accent || '';
  }
  renderSegments();
  renderImages();
  renderEmojis();
  renderComponentList();
  updateComponentOverlay();
  updateMobileEndCardChip();
  applyStylePreview();
  renderTimeline();
  $('durationSummary').hidden = false;
}

function fmtTime(s) {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}.${Math.floor((s % 1) * 10)}`;
}

function renderSegments() {
  const list = $('segmentList');
  list.innerHTML = `
    <div class="transcript-legend"><span><i class="kept-dot"></i> Kept in video</span><span><i class="removed-dot"></i> Removed from video</span><small>Click a word to cut or restore it</small></div>
    <div id="trackedTranscript" class="tracked-transcript" aria-label="Full transcript with tracked cuts"></div>
    <details class="text-edit-details">
      <summary><i class="ph ph-pencil-simple"></i> Edit the kept transcript as text</summary>
      <textarea id="transcriptEditor" class="transcript-editor" spellcheck="true" aria-label="Kept English transcript"></textarea>
    </details>`;

  const editor = $('transcriptEditor');
  editor.value = segments.map((segment) => segment.text).filter(Boolean).join(' ');
  renderTrackedTranscript();
  updateTranscriptEditNote();
  editor.addEventListener('input', () => {
    applyParagraphDeletionToSegments(segments, editor.value);
    renderTrackedTranscript();
    refreshTimelinePlan();
    updateOverlay();
  });
}

function transcriptWordStates() {
  return segments.flatMap((segment, segmentIndex) => {
    const sourceWords = `${segment.sourceText ?? segment.text ?? ''}`.trim().split(/\s+/).filter(Boolean);
    const editedWords = `${segment.text ?? ''}`.trim().split(/\s+/).filter(Boolean);
    const keptIndices = new Set();
    let cursor = 0;
    for (const editedWord of editedWords) {
      const target = editedWord.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
      for (let index = cursor; index < sourceWords.length; index++) {
        const candidate = sourceWords[index].toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
        if (candidate !== target) continue;
        keptIndices.add(index);
        cursor = index + 1;
        break;
      }
    }
    return sourceWords.map((word, sourceIndex) => ({
      word, segmentIndex, sourceIndex, sourceCount: sourceWords.length,
      kept: keptIndices.has(sourceIndex),
    }));
  });
}

function renderTrackedTranscript() {
  const root = $('trackedTranscript');
  if (!root) return;
  root.replaceChildren();
  const states = transcriptWordStates();
  states.forEach((state) => {
    const word = document.createElement('button');
    word.type = 'button';
    word.className = `tracked-word${state.kept ? '' : ' removed'}`;
    word.textContent = state.word;
    word.ariaPressed = `${!state.kept}`;
    word.title = state.kept ? 'Click to remove this word from the video' : 'Click to restore this word';
    word.addEventListener('click', () => {
      state.kept = !state.kept;
      const keptBySegment = segments.map(() => []);
      states.forEach((item) => {
        if (item.kept) keptBySegment[item.segmentIndex].push(item.word);
      });
      segments.forEach((segment, index) => { segment.text = keptBySegment[index].join(' '); });
      const editor = $('transcriptEditor');
      if (editor) editor.value = segments.map((segment) => segment.text).filter(Boolean).join(' ');
      const segment = segments[state.segmentIndex];
      const duration = Math.max(.01, segment.end - segment.start);
      video.currentTime = segment.words?.[state.sourceIndex]?.start ??
        segment.start + duration * (state.sourceIndex / state.sourceCount);
      renderTrackedTranscript();
      refreshTimelinePlan();
      updateOverlay();
    });
    root.appendChild(word);
  });
}

function updateTranscriptEditNote() {
  const originalCount = segments.reduce((sum, segment) =>
    sum + `${segment.sourceText ?? ''}`.trim().split(/\s+/).filter(Boolean).length, 0);
  const keptCount = segments.reduce((sum, segment) =>
    sum + `${segment.text ?? ''}`.trim().split(/\s+/).filter(Boolean).length, 0);
  const removed = originalCount - keptCount;
  const seconds = timelinePlan?.removedSeconds || 0;
  $('transcriptEditNote').textContent = removed > 0 || seconds > 0.1
    ? `${removed} word${removed === 1 ? '' : 's'} removed · preview is ${seconds.toFixed(1)}s shorter`
    : 'Delete any English words to cut their spoken time.';
  updateMobileAutoCutChip();
}

function refreshTimelinePlan() {
  if (!segments.length || !Number.isFinite(video.duration)) return;
  hasUnexportedWork = true;
  timelinePlan = buildTimelinePlan(segments, video.duration, {
    removePauses: $('removePauses').checked,
    silences,
  });
  updateTranscriptEditNote();
  updateDurationDisplays();
  enforceCutPlayback();
  renderTimeline();
}

function restoreTranscript() {
  segments.forEach((segment) => { segment.text = segment.sourceText; });
  const editor = $('transcriptEditor');
  if (editor) editor.value = segments.map((segment) => segment.text).join(' ');
  renderTrackedTranscript();
  refreshTimelinePlan();
  updateOverlay();
}

// live subtitle overlay synced to video
function currentSegment() {
  const t = video.currentTime;
  const segment = segments.find((item) => t >= item.start && t <= item.end);
  if (!segment) return null;
  const sourceText = `${segment.sourceText ?? segment.text ?? ''}`.trim();
  if (`${segment.text ?? ''}`.trim() === sourceText) {
    const words = sourceText.split(/\s+/).filter(Boolean);
    const progress = Math.max(0, Math.min(.999, (t - segment.start) / Math.max(.05, segment.end - segment.start)));
    return { ...segment, activeWordIndex: Math.min(words.length - 1, Math.floor(progress * words.length)) };
  }
  const sourceWords = sourceText.split(/\s+/).filter(Boolean);
  const run = retainedWordRuns(segment).find((item) => {
    const bounds = retainedRunBounds(segment, item);
    return t >= bounds.start - .02 && t <= bounds.end + .02;
  });
  if (!run) return null;
  const runBounds = retainedRunBounds(segment, run);
  return {
    ...segment,
    text: sourceWords.slice(run.startIndex, run.endIndex + 1).join(' '),
    zh: '',
    activeWordIndex: Math.min(
      run.endIndex - run.startIndex,
      Math.floor(Math.max(0, Math.min(.999, (t - runBounds.start) / Math.max(.05, runBounds.end - runBounds.start))) * (run.endIndex - run.startIndex + 1)),
    ),
  };
}

function renderCaptionWords(element, text, activeWordIndex = -1) {
  element.replaceChildren();
  const words = `${text || ''}`.trim().split(/\s+/).filter(Boolean);
  words.forEach((word, index) => {
    const span = document.createElement('span');
    span.className = `caption-word${index === activeWordIndex ? ' is-active' : ''}`;
    span.textContent = word;
    element.appendChild(span);
  });
}

function updateOverlay() {
  const seg = currentSegment();
  renderCaptionWords($('subZh'), seg?.zh || '', -1);
  renderCaptionWords($('subEn'), seg?.text || '', seg?.activeWordIndex ?? -1);
  const subHasText = Boolean((seg?.zh || '').trim() || (seg?.text || '').trim());
  const subOverlay = $('subOverlay');
  subOverlay.style.pointerEvents = subHasText ? 'auto' : 'none';
  subOverlay.classList.toggle('overlay-draggable', subHasText);
  updateEntityOverlay();
  updateEmojiOverlay();
  updateComponentOverlay();
  updateTitleOverlayVisibility();
  updateOverlaySelectionBox();
}

function enforceCutPlayback() {
  if (!$('previewCuts').checked || !timelinePlan) return;
  const nextTime = playableSourceTime(timelinePlan, video.currentTime);
  if (nextTime === null) {
    video.pause();
    if (!timelinePlan.intervals.length) video.currentTime = 0;
    return;
  }
  if (Math.abs(nextTime - video.currentTime) > 0.001) video.currentTime = nextTime;
}

function prepareCutPlayback() {
  if (!$('previewCuts').checked || !timelinePlan) return true;
  if (!timelinePlan.intervals.length) {
    showError('Keep at least one word in the transcript before previewing.');
    return false;
  }
  const first = timelinePlan.intervals[0];
  const nextTime = playableSourceTime(timelinePlan, video.currentTime);
  if (nextTime === null || video.ended) {
    video.currentTime = first.start + 0.005;
  } else if (Math.abs(nextTime - video.currentTime) > 0.001) {
    video.currentTime = nextTime;
  }
  return true;
}

function updateDurationDisplays() {
  if (!Number.isFinite(video.duration)) return;
  const editedDuration = timelinePlan?.outputDuration || video.duration;
  $('originalDuration').textContent = fmtTime(video.duration);
  $('editedDuration').textContent = fmtTime(editedDuration);
  $('transportDuration').textContent = fmtTime(editedDuration);
  const displayedTime = timelinePlan && $('previewCuts').checked
    ? timelinePlan.mapTime(video.currentTime)
    : video.currentTime;
  $('currentTime').textContent = fmtTime(displayedTime);
  const progressDuration = timelinePlan && $('previewCuts').checked
    ? timelinePlan.outputDuration
    : video.duration;
  $('videoProgress').value = progressDuration
    ? Math.round((displayedTime / progressDuration) * 1000)
    : 0;
  updateTimelinePlayhead();
  const durationChip = $('mobileDurationChip');
  if (durationChip) {
    const delta = video.duration - editedDuration;
    durationChip.textContent = delta > 0.15
      ? `${fmtTime(video.duration)} → ${fmtTime(editedDuration)} · ${delta.toFixed(1)}s tighter`
      : fmtTime(video.duration);
  }
}

video.addEventListener('loadedmetadata', () => {
  if (!Number.isFinite(titleTiming.end)) titleTiming.end = Math.min(video.duration, 4);
  refreshTimelinePlan();
  updateDurationDisplays();
  renderTimeline();
});
video.addEventListener('error', () => {
  if (!video.getAttribute('src')) return;
  showError('The preview video is no longer available. Upload it again to restore this project.');
});
video.addEventListener('timeupdate', () => { enforceCutPlayback(); updateOverlay(); updateDurationDisplays(); });
let cutPreviewFrame = null;
function monitorCutPreview() {
  enforceCutPlayback();
  updateOverlay();
  updateDurationDisplays();
  if (!video.paused) {
    cutPreviewFrame = video.requestVideoFrameCallback
      ? video.requestVideoFrameCallback(monitorCutPreview)
      : requestAnimationFrame(monitorCutPreview);
  }
}
video.addEventListener('play', () => {
  $('playPauseBtn').innerHTML = '<i class="ph ph-pause"></i>';
  $('playPauseBtn').ariaLabel = 'Pause';
  monitorCutPreview();
});
video.addEventListener('pause', () => {
  $('playPauseBtn').innerHTML = '<i class="ph ph-play"></i>';
  $('playPauseBtn').ariaLabel = 'Play';
  if (cutPreviewFrame != null) {
    if (video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(cutPreviewFrame);
    else cancelAnimationFrame(cutPreviewFrame);
    cutPreviewFrame = null;
  }
});
$('playPauseBtn').addEventListener('click', async () => {
  if (!video.paused) {
    video.pause();
    return;
  }
  if (video.readyState === HTMLMediaElement.HAVE_NOTHING) {
    showError('The preview is still loading. Try again in a moment.');
    return;
  }
  if (!prepareCutPlayback()) return;
  try {
    await video.play();
  } catch (error) {
    // Chromium raises AbortError when the cut guard pauses at the exact end of
    // a playable interval. This is expected and should not become a red error.
    if (error.name === 'AbortError' || /interrupted by a call to pause/i.test(error.message)) return;
    showError(`Preview could not start: ${error.message}`);
  }
});
$('fullscreenBtn').addEventListener('click', () => video.requestFullscreen?.());
$('videoProgress').addEventListener('input', (event) => {
  if (!Number.isFinite(video.duration)) return;
  if (timelinePlan && $('previewCuts').checked) {
    const outputTime = (+event.target.value / 1000) * timelinePlan.outputDuration;
    video.currentTime = timelinePlan.sourceTime(outputTime);
  } else {
    video.currentTime = (+event.target.value / 1000) * video.duration;
  }
});
$('previewCuts').addEventListener('change', () => { enforceCutPlayback(); updateDurationDisplays(); });
$('restoreTranscriptBtn').addEventListener('click', restoreTranscript);
$('undoBtn').addEventListener('click', restoreTranscript);

function updateEntityOverlay() {
  const t = video.currentTime;
  const image = images.find((item) => item.enabled && t >= item.start && t <= item.end);
  const overlay = $('entityOverlay');
  overlay.hidden = !image;
  if (!image) return;
  if ($('entityImage').src !== new URL(image.url, location.href).href) $('entityImage').src = image.url;
  $('entityImage').alt = image.label;
  $('entityLabel').textContent = image.label;
}

function updateEmojiOverlay() {
  const t = video.currentTime;
  const item = emojis.find((emoji) => emoji.enabled !== false && t >= emoji.start && t <= emoji.end);
  const overlay = $('emojiOverlay');
  overlay.hidden = !item;
  if (!item) return;
  overlay.querySelector('span').textContent = item.emoji;
  overlay.ariaLabel = `${item.emoji} emoji overlay`;
}

function renderImages() {
  const list = $('imageList');
  list.innerHTML = '';
  const automaticCount = images.filter((image) => image.type !== 'manual').length;
  $('imageMatchStatus').textContent = automaticCount
    ? `${automaticCount} automatic match${automaticCount === 1 ? '' : 'es'} · click one to preview`
    : '';
  if (!images.length) {
    list.innerHTML = '<div class="image-empty">No confident matches yet. Try Find visuals, or add a specific search below.</div>';
    renderTimeline();
    return;
  }
  images.forEach((image, i) => {
    const row = document.createElement('div');
    row.className = 'image-item';
    row.innerHTML = `
      <img alt="" />
      <div><strong></strong><small></small></div>
      <input type="checkbox" aria-label="Show this image" />`;
    row.querySelector('img').src = image.url;
    row.querySelector('img').alt = image.label;
    row.querySelector('strong').textContent = image.label;
    const source = image.source === 'openverse' ? ' · Openverse' : image.source === 'wikipedia' ? ' · Wikipedia' : '';
    row.querySelector('small').textContent = `${fmtTime(image.start)} – ${fmtTime(image.end)}${source}`;
    const toggle = row.querySelector('input');
    toggle.checked = image.enabled !== false;
    toggle.addEventListener('change', () => {
      hasUnexportedWork = true;
      images[i].enabled = toggle.checked;
      updateEntityOverlay();
      renderTimeline();
    });
    row.addEventListener('click', (event) => {
      if (event.target === toggle) return;
      video.currentTime = image.start;
      video.play();
    });
    list.appendChild(row);
  });
  renderTimeline();
}

$('refreshImagesBtn').addEventListener('click', async () => {
  if (!jobId || !segments.length) return;
  const button = $('refreshImagesBtn');
  button.disabled = true;
  button.innerHTML = '<i class="ph ph-spinner ph-spin"></i> Matching…';
  $('imageMatchStatus').textContent = 'Reading the transcript and finding relevant pictures…';
  try {
    const res = await fetch(`/api/images/${jobId}/auto`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ segments }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not find matching visuals');
    images = data.images || [];
    renderImages();
    updateEntityOverlay();
  } catch (err) {
    showError(err.message);
    $('imageMatchStatus').textContent = '';
  } finally {
    button.disabled = false;
    button.innerHTML = '<i class="ph ph-sparkle"></i> Find visuals';
  }
});

$('addImageBtn').addEventListener('click', async () => {
  const query = $('imageQuery').value.trim();
  if (!query) return;
  const btn = $('addImageBtn');
  btn.disabled = true;
  btn.textContent = 'Finding…';
  const start = video.currentTime;
  try {
    const res = await fetch(`/api/images/${jobId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, start, end: start + 3.5 }),
    });
    if (!res.ok) throw new Error((await res.json()).error || 'image not found');
    hasUnexportedWork = true;
    images.push(await res.json());
    $('imageQuery').value = '';
    renderImages();
    updateEntityOverlay();
  } catch (err) {
    showError(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Add here';
  }
});
$('imageQuery').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('addImageBtn').click();
});

function emojiPngData(emoji) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, 256, 256);
  ctx.font = '176px "Apple Color Emoji", "Segoe UI Emoji", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(emoji, 128, 132);
  return canvas.toDataURL('image/png');
}

function renderEmojis() {
  const list = $('emojiList');
  list.innerHTML = '';
  if (!emojis.length) {
    list.innerHTML = '<div class="image-empty">No emojis added yet.</div>';
    renderTimeline();
    return;
  }
  emojis.forEach((emoji, index) => {
    const row = document.createElement('div');
    row.className = 'emoji-item';
    row.innerHTML = '<span></span><small></small><input type="checkbox" aria-label="Show this emoji" />';
    row.querySelector('span').textContent = emoji.emoji;
    row.querySelector('small').textContent = `${fmtTime(emoji.start)} – ${fmtTime(emoji.end)}`;
    const toggle = row.querySelector('input');
    toggle.checked = emoji.enabled !== false;
    toggle.addEventListener('change', () => {
      hasUnexportedWork = true;
      emojis[index].enabled = toggle.checked;
      updateEmojiOverlay();
      renderTimeline();
    });
    row.addEventListener('click', (event) => {
      if (event.target === toggle) return;
      video.currentTime = emoji.start;
      updateEmojiOverlay();
    });
    list.appendChild(row);
  });
  renderTimeline();
}

document.querySelectorAll('[data-emoji]').forEach((button) => {
  button.addEventListener('click', () => {
    $('emojiInput').value = button.dataset.emoji;
    document.querySelectorAll('[data-emoji]').forEach((item) => item.classList.toggle('selected', item === button));
  });
});

$('addEmojiBtn').addEventListener('click', async () => {
  const emoji = $('emojiInput').value.trim();
  if (!emoji) return;
  const btn = $('addEmojiBtn');
  btn.disabled = true;
  btn.textContent = 'Adding…';
  const start = video.currentTime;
  try {
    const res = await fetch(`/api/emojis/${jobId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emoji, start, end: start + 2.5, pngData: emojiPngData(emoji) }),
    });
    if (!res.ok) throw new Error((await res.json()).error || 'emoji could not be added');
    hasUnexportedWork = true;
    emojis.push(await res.json());
    renderEmojis();
    updateEmojiOverlay();
  } catch (err) {
    showError(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Add here';
  }
});
$('emojiInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('addEmojiBtn').click();
});

// ---------- reusable video components ----------
const COMPONENT_PRESETS = {
  'opening-title': {
    name: 'Opening title', icon: 'ph-text-t', title: 'Your story starts here',
    subtitle: 'A short opening hook', position: 'top', duration: 3.5,
    textColor: '#ffffff', accentColor: '#d84f3d', backgroundColor: '#201f1b', animation: 'fade',
  },
  'lower-third': {
    name: 'Lower third', icon: 'ph-identification-card', title: 'Your name',
    subtitle: 'Role or context', position: 'bottom', duration: 4,
    textColor: '#ffffff', accentColor: '#55b9af', backgroundColor: '#201f1b', animation: 'fade',
  },
  callout: {
    name: 'Callout', icon: 'ph-quotes', title: 'Put the key idea here',
    subtitle: 'Optional supporting detail', position: 'center', duration: 3.5,
    textColor: '#ffffff', accentColor: '#d84f3d', backgroundColor: '#201f1b', animation: 'pop',
  },
  'end-card': {
    name: 'End card', icon: 'ph-flag-checkered', title: 'Follow for part two',
    subtitle: '@yourhandle', position: 'center', duration: 3,
    textColor: '#f7f2e9', accentColor: '#d84f3d', backgroundColor: '#201f1b', animation: 'fade',
  },
  custom: {
    name: 'Custom overlay', icon: 'ph-plus-square', title: 'Your custom message',
    subtitle: 'Add optional supporting text', position: 'top', duration: 3.5,
    textColor: '#ffffff', accentColor: '#a8ff4f', backgroundColor: '#201f1b', animation: 'fade',
  },
};

function componentId() {
  return globalThis.crypto?.randomUUID?.() || `component-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function componentTimeRange(preset) {
  const duration = Number.isFinite(video.duration) ? video.duration : 0;
  if (preset === 'opening-title') return { start: 0, end: Math.min(duration || 3.5, 3.5) };
  if (preset === 'end-card') {
    const end = duration || 3;
    return { start: Math.max(0, end - 3), end };
  }
  const start = Math.max(0, Number(video.currentTime) || 0);
  return { start, end: Math.min(duration || start + COMPONENT_PRESETS[preset].duration, start + COMPONENT_PRESETS[preset].duration) };
}

function addComponent(preset, overrides = {}) {
  const defaults = COMPONENT_PRESETS[preset];
  if (!defaults) return;
  hasUnexportedWork = true;
  const range = componentTimeRange(preset);
  const item = {
    id: componentId(), type: preset, enabled: true,
    title: defaults.title, subtitle: defaults.subtitle,
    start: range.start, end: Math.max(range.start + .1, range.end),
    position: defaults.position, animation: defaults.animation,
    textColor: defaults.textColor, accentColor: defaults.accentColor,
    backgroundColor: defaults.backgroundColor,
    ...overrides,
  };
  item.start = Math.max(0, Number(item.start) || 0);
  item.end = Math.max(item.start + .1, Number(item.end) || item.start + defaults.duration);
  components.push(item);
  selectComponent(item.id);
  renderComponentList();
  video.currentTime = item.start;
  updateComponentOverlay();
  updateMobileEndCardChip();
  return item;
}

const AGENT_COLORS = {
  lime: '#a8ff4f', green: '#a8ff4f', coral: '#e55a46', orange: '#ed7b42',
  blue: '#5c9df2', cyan: '#55b9af', pink: '#ed70a7', purple: '#9c7cf4', yellow: '#ffd75c',
};

function quotedAgentText(prompt) {
  const quoted = prompt.match(/[“\"]([^”\"]+)[”\"]/);
  if (quoted) return quoted[1].trim();
  const says = prompt.match(/(?:says?|reading|text(?: is|:)?|called)\s+(.+?)(?:,?\s+(?:with|for|at|on|in)\b|$)/i);
  return says?.[1]?.trim().replace(/[.!]$/, '') || '';
}

function parseAgentComponent(prompt) {
  const lower = prompt.toLocaleLowerCase();
  const type = /end card|outro|follow|subscribe/.test(lower) ? 'end-card'
    : /lower third|name tag|nameplate/.test(lower) ? 'lower-third'
      : /opening|title|hook|headline/.test(lower) ? 'opening-title'
        : /quote|stat|number|callout/.test(lower) ? 'callout' : 'custom';
  const defaults = COMPONENT_PRESETS[type];
  const durationMatch = lower.match(/\bfor\s+(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)\b/)
    || lower.match(/\b(?:lasting|duration(?: of)?)\s+(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)\b/);
  const atMatch = lower.match(/(?:at|from)\s+(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)?\b/);
  const duration = Math.min(30, Math.max(.5, Number(durationMatch?.[1]) || defaults.duration));
  const videoDuration = Number.isFinite(video.duration) ? video.duration : Infinity;
  const requestedStart = atMatch ? Number(atMatch[1]) : Number(video.currentTime) || 0;
  const start = type === 'opening-title' ? 0 : type === 'end-card' && Number.isFinite(video.duration)
    ? Math.max(0, video.duration - duration) : Math.max(0, Math.min(videoDuration, requestedStart));
  const namedColor = Object.entries(AGENT_COLORS).find(([name]) => lower.includes(name));
  const hexColor = prompt.match(/#[0-9a-f]{6}\b/i)?.[0];
  const accentColor = hexColor || namedColor?.[1] || defaults.accentColor;
  const rawTitle = quotedAgentText(prompt);
  const title = rawTitle || (type === 'callout' ? 'Key idea' : defaults.title);
  const subtitleMatch = prompt.match(/(?:underneath|subtitle|supporting text)\s+(?:says?\s+)?[“\"]?([^”\"]+)[”\"]?$/i);
  return {
    type,
    title: title.slice(0, 100),
    subtitle: (subtitleMatch?.[1]?.trim() || defaults.subtitle).slice(0, 140),
    start,
    end: Math.min(videoDuration, start + duration),
    position: /\btop\b/.test(lower) ? 'top' : /\bbottom\b/.test(lower) ? 'bottom' : defaults.position,
    animation: /no animation|static/.test(lower) ? 'none' : /pop|bounce|spring/.test(lower) ? 'pop' : 'fade',
    textColor: defaults.textColor,
    accentColor,
    backgroundColor: /transparent|no background/.test(lower) ? '#201f1b' : defaults.backgroundColor,
  };
}

function appendAgentMessage(role, text, result) {
  const conversation = $('agentConversation');
  const message = document.createElement('div');
  message.className = `agent-message agent-message-${role}`;
  if (role === 'assistant') {
    const avatar = document.createElement('span');
    avatar.className = 'agent-avatar';
    avatar.innerHTML = '<i class="ph ph-sparkle"></i>';
    message.appendChild(avatar);
  }
  const body = document.createElement('div');
  const paragraph = document.createElement('p');
  paragraph.textContent = text;
  body.appendChild(paragraph);
  if (result) {
    const receipt = document.createElement('div');
    receipt.className = 'agent-result';
    receipt.innerHTML = '<i class="ph ph-check-circle"></i>';
    const label = document.createElement('span');
    label.textContent = result;
    receipt.appendChild(label);
    body.appendChild(receipt);
  }
  message.appendChild(body);
  conversation.appendChild(message);
  conversation.scrollTop = conversation.scrollHeight;
}

async function generateAutoTitle() {
  const btn = $('autoTitleBtn');
  if (!segments || !segments.length) {
    showError('Please wait for the transcript to finish transcribing before generating a title.');
    return;
  }

  const originalContent = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="ph ph-circle-notch ph-spin"></i> Generating title…';
  }

  try {
    const res = await fetch(`/api/generate-title/${jobId || ''}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ segments }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Title generation failed');

    if (data.title) {
      $('titleZh').value = data.title;
      $('titleAccent').value = data.accent || '';
      video.currentTime = 0;
      applyStylePreview();
      updateDurationDisplays();

      const titleCard = document.querySelector('.title-card');
      if (titleCard && !titleCard.hasAttribute('open')) {
        titleCard.setAttribute('open', '');
      }
    }
  } catch (err) {
    showError(err.message || 'Could not generate title.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalContent || '<i class="ph ph-sparkle"></i> Generate title from video';
    }
  }
}

async function runMotionAgent(prompt) {
  const cleanPrompt = prompt.trim();
  if (!cleanPrompt) return;
  appendAgentMessage('user', cleanPrompt);
  const button = $('agentSendBtn');
  button.disabled = true;
  button.innerHTML = '<i class="ph ph-circle-notch ph-spin"></i>';

  const lower = cleanPrompt.toLocaleLowerCase();
  if (/\b(?:generate|make|create|auto)\b.*\btitle\b|\btitle\b.*\b(?:video|hook|about)\b/.test(lower)) {
    await generateAutoTitle();
    const titleVal = $('titleZh').value;
    const accentVal = $('titleAccent').value;
    appendAgentMessage('assistant', 'I analyzed your transcript, generated a video title hook, and placed it on screen!', `${titleVal} (highlight: "${accentVal}")`);
    $('agentPrompt').value = '';
    button.disabled = false;
    button.innerHTML = '<i class="ph ph-arrow-up"></i>';
    return;
  }

  await new Promise((resolve) => setTimeout(resolve, 280));
  const spec = parseAgentComponent(cleanPrompt);
  const item = addComponent(spec.type, spec);
  const preset = COMPONENT_PRESETS[item.type];
  appendAgentMessage('assistant', `I created a ${preset.name.toLocaleLowerCase()} and placed it on the timeline. You can fine-tune it in Components.`, `${item.title} · ${item.start.toFixed(1)}–${item.end.toFixed(1)}s · ${item.animation}`);
  $('agentPrompt').value = '';
  button.disabled = false;
  button.innerHTML = '<i class="ph ph-arrow-up"></i>';
}

$('agentComposer').addEventListener('submit', (event) => {
  event.preventDefault();
  runMotionAgent($('agentPrompt').value);
});
$('agentPrompt').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('agentComposer').requestSubmit();
  }
});
document.querySelectorAll('[data-agent-prompt]').forEach((button) => button.addEventListener('click', () => {
  $('agentPrompt').value = button.dataset.agentPrompt;
  $('agentPrompt').focus();
}));

function addSavedComponent(template) {
  const defaults = template?.component;
  if (!defaults || !COMPONENT_PRESETS[defaults.type]) return;
  const start = Math.max(0, Number(video.currentTime) || 0);
  const videoEnd = Number.isFinite(video.duration) ? video.duration : start + defaults.duration;
  const end = Math.max(start + .1, Math.min(videoEnd, start + (Number(defaults.duration) || 3)));
  const item = {
    ...defaults,
    id: componentId(),
    enabled: true,
    start,
    end,
    libraryName: template.name,
  };
  delete item.duration;
  components.push(item);
  selectComponent(item.id);
  renderComponentList();
  video.currentTime = item.start;
  updateComponentOverlay();
}

function currentComponent() {
  return components.find((item) => item.id === selectedComponentId) || null;
}

function selectComponent(id) {
  selectedComponentId = id;
  const item = currentComponent();
  $('componentEditor').hidden = !item;
  if (!item) return;
  const preset = COMPONENT_PRESETS[item.type];
  $('componentEditorName').textContent = preset?.name || 'Component';
  $('componentTitle').value = item.title;
  $('componentSubtitle').value = item.subtitle;
  $('componentStart').value = item.start.toFixed(1);
  $('componentEnd').value = item.end.toFixed(1);
  $('componentPosition').value = item.position;
  $('componentAnimation').value = item.animation;
  $('componentTextColor').value = item.textColor;
  $('componentAccentColor').value = item.accentColor;
  $('componentBackgroundColor').value = item.backgroundColor;
  $('componentTemplateName').value = item.libraryName || item.title || preset?.name || '';
  renderComponentList();
}

function renderSavedComponentList() {
  const list = $('savedComponentList');
  list.replaceChildren();
  $('savedComponentCount').textContent = `${savedComponents.length} saved`;
  if (!savedComponents.length) {
    const empty = document.createElement('div');
    empty.className = 'saved-component-empty';
    empty.textContent = 'Edit a component, then save it here for future videos.';
    list.appendChild(empty);
    return;
  }
  savedComponents.forEach((template) => {
    const preset = COMPONENT_PRESETS[template.component?.type];
    const row = document.createElement('div');
    row.className = 'saved-component-item';
    row.innerHTML = `<button type="button" class="saved-component-add"><i class="ph ${preset?.icon || 'ph-squares-four'}"></i><span><strong></strong><small></small></span></button><button type="button" class="saved-component-delete" aria-label="Delete saved component" title="Delete"><i class="ph ph-trash"></i></button>`;
    row.querySelector('strong').textContent = template.name;
    row.querySelector('small').textContent = `${preset?.name || 'Component'} · ${Number(template.component?.duration || 3).toFixed(1)}s`;
    row.querySelector('.saved-component-add').addEventListener('click', () => addSavedComponent(template));
    row.querySelector('.saved-component-delete').addEventListener('click', async () => {
      try {
        const response = await fetch(`/api/component-library/${encodeURIComponent(template.id)}`, { method: 'DELETE' });
        if (!response.ok) throw new Error((await response.json()).error || 'Could not delete this saved component.');
        savedComponents = savedComponents.filter((item) => item.id !== template.id);
        renderSavedComponentList();
      } catch (error) {
        showError(error.message);
      }
    });
    list.appendChild(row);
  });
}

async function loadComponentLibrary() {
  try {
    const response = await fetch('/api/component-library');
    if (!response.ok) throw new Error('Could not load your saved components.');
    savedComponents = (await response.json()).items || [];
    renderSavedComponentList();
  } catch (error) {
    showError(error.message);
  }
}

async function saveCurrentComponent() {
  const item = currentComponent();
  if (!item) return;
  updateSelectedComponent();
  const button = $('saveComponentBtn');
  const original = button.innerHTML;
  button.disabled = true;
  button.textContent = 'Saving…';
  try {
    const response = await fetch('/api/component-library', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: $('componentTemplateName').value.trim() || item.title || 'Saved component',
        component: item,
      }),
    });
    const saved = await response.json();
    if (!response.ok) throw new Error(saved.error || 'Could not save this component.');
    savedComponents.unshift(saved);
    item.libraryName = saved.name;
    $('componentTemplateName').value = saved.name;
    renderSavedComponentList();
    button.innerHTML = '<i class="ph ph-check"></i> Saved';
    setTimeout(() => { button.innerHTML = original; }, 1200);
  } catch (error) {
    button.innerHTML = original;
    showError(error.message);
  } finally {
    button.disabled = false;
  }
}

function renderComponentList() {
  const list = $('componentList');
  list.replaceChildren();
  $('componentCount').textContent = components.length;
  if (!components.length) {
    const empty = document.createElement('div');
    empty.className = 'component-empty';
    empty.textContent = 'No components yet. Choose a preset above.';
    list.appendChild(empty);
    renderTimeline();
    return;
  }
  components.forEach((item) => {
    const preset = COMPONENT_PRESETS[item.type];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `component-list-item${item.id === selectedComponentId ? ' selected' : ''}`;
    button.innerHTML = `<i class="ph ${preset?.icon || 'ph-squares-four'}"></i><span><strong></strong><small></small></span><i class="ph ph-caret-right"></i>`;
    button.querySelector('strong').textContent = item.title || preset?.name || 'Untitled component';
    button.querySelector('small').textContent = `${preset?.name || item.type} · ${fmtTime(item.start)}–${fmtTime(item.end)}`;
    button.addEventListener('click', () => {
      selectComponent(item.id);
      video.currentTime = item.start;
      updateComponentOverlay();
    });
    list.appendChild(button);
  });
  renderTimeline();
}

function updateSelectedComponent() {
  const item = currentComponent();
  if (!item) return;
  hasUnexportedWork = true;
  const start = Math.max(0, Number($('componentStart').value) || 0);
  const end = Math.max(start + .1, Number($('componentEnd').value) || start + .1);
  Object.assign(item, {
    title: $('componentTitle').value,
    subtitle: $('componentSubtitle').value,
    start, end,
    position: $('componentPosition').value,
    animation: $('componentAnimation').value,
    textColor: $('componentTextColor').value,
    accentColor: $('componentAccentColor').value,
    backgroundColor: $('componentBackgroundColor').value,
  });
  if (+$('componentEnd').value !== end) $('componentEnd').value = end.toFixed(1);
  renderComponentList();
  updateComponentOverlay();
}

function updateComponentOverlay() {
  const root = $('componentOverlay');
  const t = Number(video.currentTime) || 0;
  const active = components.filter((item) => item.enabled !== false && t >= item.start && t <= item.end);
  const activeIds = new Set(active.map((item) => item.id));
  root.querySelectorAll('.video-component').forEach((node) => {
    if (!activeIds.has(node.dataset.componentId)) node.remove();
  });
  active.forEach((item) => {
    let node = root.querySelector(`[data-component-id="${CSS.escape(item.id)}"]`);
    if (!node) {
      node = document.createElement('div');
      node.dataset.componentId = item.id;
      root.appendChild(node);
    }
    node.className = `video-component type-${item.type} position-${item.position} anim-${item.animation}`;
    node.style.setProperty('--component-text', item.textColor);
    node.style.setProperty('--component-accent', item.accentColor);
    node.style.setProperty('--component-bg', item.backgroundColor);
    node.replaceChildren();
    const kicker = document.createElement('span');
    kicker.className = 'component-kicker';
    kicker.textContent = COMPONENT_PRESETS[item.type]?.name || 'Overlay';
    const heading = document.createElement('strong');
    heading.className = 'component-heading';
    heading.textContent = item.title;
    const copy = document.createElement('span');
    copy.className = 'component-copy';
    copy.textContent = item.subtitle;
    if (item.type !== 'end-card') node.appendChild(kicker);
    node.appendChild(heading);
    if (item.subtitle) node.appendChild(copy);
  });
}

document.querySelectorAll('[data-component-preset]').forEach((button) => {
  button.addEventListener('click', () => addComponent(button.dataset.componentPreset));
});
const componentDetails = document.querySelector('.component-card');
componentDetails.addEventListener('toggle', () => {
  if (!componentDetails.open) return;
  componentDetails.classList.add('just-opened');
  setTimeout(() => componentDetails.classList.remove('just-opened'), 240);
});
['componentTitle', 'componentSubtitle', 'componentStart', 'componentEnd', 'componentPosition', 'componentAnimation', 'componentTextColor', 'componentAccentColor', 'componentBackgroundColor'].forEach((id) =>
  $(id).addEventListener('input', updateSelectedComponent)
);
$('componentAtPlayhead').addEventListener('click', () => {
  const item = currentComponent();
  if (!item) return;
  const length = Math.max(.5, item.end - item.start);
  item.start = Math.max(0, Number(video.currentTime) || 0);
  item.end = Math.min(Number.isFinite(video.duration) ? video.duration : item.start + length, item.start + length);
  selectComponent(item.id);
  updateComponentOverlay();
});
$('deleteComponentBtn').addEventListener('click', () => {
  if (!selectedComponentId) return;
  hasUnexportedWork = true;
  components = components.filter((item) => item.id !== selectedComponentId);
  selectedComponentId = components.at(-1)?.id || null;
  selectComponent(selectedComponentId);
  $('componentEditor').hidden = !selectedComponentId;
  renderComponentList();
  updateComponentOverlay();
  updateMobileEndCardChip();
});
$('saveComponentBtn').addEventListener('click', saveCurrentComponent);
renderComponentList();
renderSavedComponentList();
loadComponentLibrary();

// ---------- visual timeline ----------
function timelineSourceDuration() {
  return Number.isFinite(video.duration) && video.duration > 0
    ? video.duration
    : Math.max(0, ...segments.map((segment) => Number(segment.end) || 0));
}

function sourceCutRanges(duration) {
  if (!duration) return [];
  const kept = timelinePlan?.intervals?.length
    ? timelinePlan.intervals
    : [{ start: 0, end: duration }];
  const ranges = [];
  let cursor = 0;
  kept.forEach((interval) => {
    const start = Math.max(0, Math.min(duration, interval.start));
    const end = Math.max(start, Math.min(duration, interval.end));
    if (start > cursor + .01) ranges.push({ start: cursor, end: start, removed: true });
    if (end > start + .01) ranges.push({ start, end, removed: false });
    cursor = Math.max(cursor, end);
  });
  if (cursor < duration - .01) ranges.push({ start: cursor, end: duration, removed: true });
  return ranges;
}

function timelineSeek(event, track) {
  const duration = timelineSourceDuration();
  if (!duration) return;
  const rect = track.getBoundingClientRect();
  video.currentTime = Math.max(0, Math.min(duration, ((event.clientX - rect.left) / rect.width) * duration));
  updateOverlay();
  updateDurationDisplays();
}

function setTimelineTiming(kind, id, start, end) {
  if (kind === 'title') {
    titleTiming = { start, end };
    return;
  }
  const collection = kind === 'image' ? images : kind === 'emoji' ? emojis : components;
  const item = collection.find((entry) => entry.id === id);
  if (item) Object.assign(item, { start, end });
}

function finishTimelineEdit(kind, id) {
  if (kind === 'component') {
    selectedComponentId = id;
    selectComponent(id);
    updateComponentOverlay();
  } else if (kind === 'image') {
    renderImages();
    updateEntityOverlay();
  } else if (kind === 'emoji') {
    renderEmojis();
    updateEmojiOverlay();
  } else if (kind === 'title') {
    applyStylePreview();
  }
  renderTimeline();
}

function makeTimelineItem(entry, duration) {
  const bar = document.createElement('div');
  bar.className = `timeline-item kind-${entry.kind}${entry.removed ? ' removed' : ''}${entry.disabled ? ' disabled' : ''}`;
  bar.dataset.kind = entry.kind;
  bar.dataset.id = entry.id || '';
  const start = Math.max(0, Number(entry.start) || 0);
  const end = Math.max(start + .01, Math.min(duration, Number(entry.end) || start + .1));
  bar.style.left = `${(start / duration) * 100}%`;
  bar.style.width = `${Math.max(.18, ((end - start) / duration) * 100)}%`;
  bar.title = `${entry.label} · ${fmtTime(start)}–${fmtTime(end)}`;
  const label = document.createElement('span');
  label.textContent = entry.label;
  bar.appendChild(label);
  if (entry.editable) {
    const startHandle = document.createElement('i');
    startHandle.className = 'timeline-handle start';
    const endHandle = document.createElement('i');
    endHandle.className = 'timeline-handle end';
    bar.append(startHandle, endHandle);
  }
  bar.addEventListener('pointerdown', (event) => {
    event.stopPropagation();
    if (!entry.editable) {
      video.currentTime = start;
      updateOverlay();
      updateDurationDisplays();
      return;
    }
    event.preventDefault();
    const track = bar.parentElement;
    const trackWidth = track.getBoundingClientRect().width;
    const original = { start, end };
    const mode = event.target.classList.contains('start') ? 'start'
      : event.target.classList.contains('end') ? 'end' : 'move';
    const originX = event.clientX;
    let moved = false;
    const onMove = (moveEvent) => {
      const delta = ((moveEvent.clientX - originX) / trackWidth) * duration;
      if (Math.abs(moveEvent.clientX - originX) > 2) moved = true;
      let nextStart = original.start;
      let nextEnd = original.end;
      if (mode === 'move') {
        const length = original.end - original.start;
        nextStart = Math.max(0, Math.min(duration - length, original.start + delta));
        nextEnd = nextStart + length;
      } else if (mode === 'start') {
        nextStart = Math.max(0, Math.min(original.end - .1, original.start + delta));
      } else {
        nextEnd = Math.max(original.start + .1, Math.min(duration, original.end + delta));
      }
      setTimelineTiming(entry.kind, entry.id, nextStart, nextEnd);
      bar.style.left = `${(nextStart / duration) * 100}%`;
      bar.style.width = `${Math.max(.18, ((nextEnd - nextStart) / duration) * 100)}%`;
      bar.title = `${entry.label} · ${fmtTime(nextStart)}–${fmtTime(nextEnd)}`;
      video.currentTime = nextStart;
      updateOverlay();
      updateDurationDisplays();
    };
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      if (!moved) {
        video.currentTime = original.start;
        if (entry.kind === 'component') {
          selectedComponentId = entry.id;
          selectComponent(entry.id);
        }
      }
      finishTimelineEdit(entry.kind, entry.id);
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp, { once: true });
  });
  return bar;
}

function addTimelineTrack(root, { label, icon, entries }) {
  const row = document.createElement('div');
  row.className = 'timeline-track-row';
  const trackLabel = document.createElement('span');
  trackLabel.className = 'timeline-track-label';
  trackLabel.innerHTML = `<i class="ph ${icon}"></i>${label}`;
  const track = document.createElement('div');
  track.className = 'timeline-track';
  track.addEventListener('pointerdown', (event) => timelineSeek(event, track));
  const duration = timelineSourceDuration();
  if (!entries.length) {
    const empty = document.createElement('span');
    empty.className = 'timeline-empty';
    empty.textContent = 'Nothing placed';
    track.appendChild(empty);
  } else {
    entries.forEach((entry) => track.appendChild(makeTimelineItem(entry, duration)));
  }
  const playhead = document.createElement('i');
  playhead.className = 'timeline-playhead';
  track.appendChild(playhead);
  row.append(trackLabel, track);
  root.appendChild(row);
}

function renderTimeline() {
  const root = $('timelineTracks');
  const ruler = $('timelineRuler');
  if (!root || !ruler) return;
  const duration = timelineSourceDuration();
  root.replaceChildren();
  ruler.replaceChildren();
  $('timelineDuration').textContent = fmtTime(duration);
  if (!duration) return;
  for (let index = 0; index <= 4; index++) {
    const tick = document.createElement('span');
    tick.className = 'timeline-tick';
    tick.style.left = `${index * 25}%`;
    tick.textContent = fmtTime(duration * index / 4);
    ruler.appendChild(tick);
  }
  ruler.onpointerdown = (event) => timelineSeek(event, ruler);
  addTimelineTrack(root, {
    label: 'Video cuts', icon: 'ph-scissors',
    entries: sourceCutRanges(duration).map((range, index) => ({
      ...range, id: `cut-${index}`, kind: 'cut', editable: false,
      label: range.removed ? 'Removed' : 'Kept video',
    })),
  });
  addTimelineTrack(root, {
    label: 'Captions', icon: 'ph-subtitles',
    entries: segments.map((segment, index) => ({
      id: `caption-${index}`, kind: 'caption', editable: false,
      start: segment.start, end: segment.end,
      label: segment.text || segment.sourceText || 'Removed caption',
      removed: !segment.text?.trim(),
    })),
  });
  addTimelineTrack(root, {
    label: 'Visuals', icon: 'ph-image',
    entries: [
      ...images.map((item) => ({ ...item, kind: 'image', editable: true, label: item.label || 'Image', disabled: item.enabled === false })),
      ...emojis.map((item) => ({ ...item, kind: 'emoji', editable: true, label: item.emoji || 'Emoji', disabled: item.enabled === false })),
    ],
  });
  const titleText = $('titleZh')?.value?.trim();
  addTimelineTrack(root, {
    label: 'Text', icon: 'ph-text-t',
    entries: [
      ...(titleText ? [{ id: 'main-title', kind: 'title', editable: true, label: titleText, start: titleTiming.start, end: titleTiming.end ?? Math.min(duration, 4) }] : []),
      ...components.map((item) => ({ ...item, kind: 'component', editable: true, label: item.title || 'Component', disabled: item.enabled === false })),
    ],
  });
  updateTimelinePlayhead();
}

function updateTimelinePlayhead() {
  const duration = timelineSourceDuration();
  if (!duration) return;
  const current = Math.max(0, Math.min(duration, Number(video.currentTime) || 0));
  document.querySelectorAll('.timeline-playhead').forEach((playhead) => {
    playhead.style.left = `${(current / duration) * 100}%`;
  });
  if ($('timelineCurrent')) $('timelineCurrent').textContent = fmtTime(current);
}

$('timelinePanel').addEventListener('toggle', () => {
  if ($('timelinePanel').open) renderTimeline();
});

// ---------- screenshot style reference ----------
function rgbToHsv(r, g, b) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  return { value: max, saturation: max === 0 ? 0 : (max - min) / max };
}

function colorDistance(a, b) {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function rgbHex({ r, g, b }) {
  return `#${[r, g, b].map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
}

function extractReferencePalette(image) {
  const canvas = document.createElement('canvas');
  canvas.width = 72;
  canvas.height = 72;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const buckets = new Map();
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 180) continue;
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    const key = `${r >> 4}-${g >> 4}-${b >> 4}`;
    const entry = buckets.get(key) || { count: 0, r: 0, g: 0, b: 0 };
    entry.count += 1;
    entry.r += r;
    entry.g += g;
    entry.b += b;
    buckets.set(key, entry);
  }
  const colors = [...buckets.values()].map((entry) => {
    const color = { r: entry.r / entry.count, g: entry.g / entry.count, b: entry.b / entry.count };
    const { saturation, value } = rgbToHsv(color.r, color.g, color.b);
    return { ...color, saturation, value, score: entry.count * (0.25 + saturation ** 2) * (0.35 + value) };
  }).filter((color) => color.value > 0.18 && color.value < 0.98);
  colors.sort((a, b) => b.score - a.score);
  const selected = [];
  for (const color of colors) {
    if (selected.every((existing) => colorDistance(existing, color) > 72)) selected.push(color);
    if (selected.length === 5) break;
  }
  return selected.map(rgbHex);
}

function renderReferencePalette(colors) {
  const palette = $('referencePalette');
  palette.replaceChildren();
  const usable = colors.length ? colors : ['#a8ff4f', '#ffffff', '#ff5c68', '#20d5db', '#000000'];
  referenceSelectedColor = usable[0];
  usable.forEach((color, index) => {
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = `palette-swatch${index === 0 ? ' selected' : ''}`;
    swatch.style.backgroundColor = color;
    swatch.title = `Use ${color}`;
    swatch.ariaLabel = `Use reference color ${color}`;
    swatch.addEventListener('click', () => {
      referenceSelectedColor = color;
      palette.querySelectorAll('.palette-swatch').forEach((item) => item.classList.toggle('selected', item === swatch));
    });
    palette.appendChild(swatch);
  });
}

function loadReferenceFile(file) {
  if (!file || !file.type.startsWith('image/')) {
    showError('Choose a PNG, JPG, or WebP screenshot.');
    return;
  }
  if (file.size > 12 * 1024 * 1024) {
    showError('The reference screenshot must be smaller than 12 MB.');
    return;
  }
  if (referenceObjectUrl) URL.revokeObjectURL(referenceObjectUrl);
  referenceObjectUrl = URL.createObjectURL(file);
  const preview = $('referencePreview');
  preview.onload = () => renderReferencePalette(extractReferencePalette(preview));
  preview.src = referenceObjectUrl;
  $('referenceName').textContent = file.name;
  $('referenceEmpty').hidden = true;
  $('referenceReady').hidden = false;
}

const referenceDropzone = $('referenceEmpty');
$('chooseReferenceBtn').addEventListener('click', (event) => {
  event.stopPropagation();
  $('referenceInput').click();
});
referenceDropzone.addEventListener('click', () => $('referenceInput').click());
referenceDropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    $('referenceInput').click();
  }
});
['dragenter', 'dragover'].forEach((name) => referenceDropzone.addEventListener(name, (event) => {
  event.preventDefault();
  referenceDropzone.classList.add('dragover');
}));
['dragleave', 'drop'].forEach((name) => referenceDropzone.addEventListener(name, (event) => {
  event.preventDefault();
  referenceDropzone.classList.remove('dragover');
}));
referenceDropzone.addEventListener('drop', (event) => loadReferenceFile(event.dataTransfer.files[0]));
referenceDropzone.addEventListener('paste', (event) => {
  const file = [...event.clipboardData.files].find((item) => item.type.startsWith('image/'));
  if (file) {
    event.preventDefault();
    loadReferenceFile(file);
  }
});
$('referenceInput').addEventListener('change', (event) => loadReferenceFile(event.target.files[0]));
$('removeReferenceBtn').addEventListener('click', () => {
  if (referenceObjectUrl) URL.revokeObjectURL(referenceObjectUrl);
  referenceObjectUrl = null;
  $('referencePreview').removeAttribute('src');
  $('referenceInput').value = '';
  $('referenceReady').hidden = true;
  $('referenceEmpty').hidden = false;
});
$('applyReferenceBtn').addEventListener('click', () => {
  $('titlePreset').value = 'editorial-lime';
  $('titleFont').value = 'didot';
  $('titleAccentColor').value = referenceSelectedColor;
  $('titleSize').value = 50;
  $('titleTop').value = 17;
  $('subtitleMode').value = 'english';
  $('subColor').value = '#ffffff';
  $('outlineColor').value = '#000000';
  $('fontSize').value = 50;
  $('positionPct').value = 12;
  applyStylePreview();
  const button = $('applyReferenceBtn');
  button.innerHTML = '<i class="ph ph-check"></i> Style applied';
  setTimeout(() => { button.innerHTML = '<i class="ph ph-sparkle"></i> Apply to title & subtitles'; }, 1600);
});

// ---------- title / text on screen ----------
function splitTitleAccent(text, requestedAccent) {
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

// ---------- style controls ----------
function getStyle() {
  return {
    fontSize: +$('fontSize').value,
    positionPct: +$('positionPct').value,
    color: $('subColor').value,
    outlineColor: $('outlineColor').value,
    subtitleMode: $('subtitleMode').value,
    removePauses: $('removePauses').checked,
    title: {
      zh: $('titleZh').value,
      preset: $('titlePreset').value,
      accent: $('titleAccent').value,
      accentColor: $('titleAccentColor').value,
      font: $('titleFont').value,
      sizePct: +$('titleSize').value,
      topPct: +$('titleTop').value,
      start: titleTiming.start,
      end: titleTiming.end,
    },
  };
}

function applyStylePreview() {
  const s = getStyle();
  const zh = $('subZh');
  const en = $('subEn');
  const captionAccent = s.title.accentColor || '#a8ff4f';
  $('subOverlay').style.setProperty('--caption-accent', captionAccent);
  $('titleOverlay').style.setProperty('--caption-accent', captionAccent);
  document.querySelector('.subtitles-settings')?.classList.toggle('subtitles-off', s.subtitleMode === 'none');
  zh.style.fontSize = 14 + (s.fontSize / 100) * 22 + 'px';
  zh.style.color = s.color;
  const oc = s.outlineColor;
  zh.style.textShadow = `-2px -2px 0 ${oc}, 2px -2px 0 ${oc}, -2px 2px 0 ${oc}, 2px 2px 0 ${oc}, 0 2px 5px rgba(0,0,0,.5)`;
  $('subOverlay').style.bottom = 5 + s.positionPct * 0.8 + '%';
  $('subOverlay').hidden = s.subtitleMode === 'none';
  zh.style.display = s.subtitleMode === 'english' || s.subtitleMode === 'none' ? 'none' : 'block';
  en.style.display = s.subtitleMode === 'chinese' || s.subtitleMode === 'none' ? 'none' : 'block';
  en.style.color = s.color;
  en.style.fontSize = s.subtitleMode === 'english'
    ? 14 + (s.fontSize / 100) * 22 + 'px'
    : '13px';
  en.style.fontWeight = s.subtitleMode === 'english' ? '900' : '700';
  en.style.textShadow = s.subtitleMode === 'english'
    ? `-2px -2px 0 ${oc}, 2px -2px 0 ${oc}, -2px 2px 0 ${oc}, 2px 2px 0 ${oc}, 0 2px 5px rgba(0,0,0,.5)`
    : `-1px -1px 0 ${oc}, 1px -1px 0 ${oc}, -1px 1px 0 ${oc}, 1px 1px 0 ${oc}`;

  const t = $('titleOverlay');
  t.replaceChildren();
  t.className = `title-${s.title.preset}`;
  const baseSize = 25 + (s.title.sizePct / 100) * 44;
  if (s.title.preset === 'editorial-lime') {
    const { main, accent } = splitTitleAccent(s.title.zh, s.title.accent);
    const mainEl = document.createElement('span');
    mainEl.className = 'title-main';
    mainEl.textContent = main;
    mainEl.style.fontFamily = TITLE_FONT_PREVIEW[s.title.font] || TITLE_FONT_PREVIEW.didot;
    mainEl.style.fontSize = `${baseSize}px`;
    const accentEl = document.createElement('span');
    accentEl.className = 'title-accent';
    accentEl.textContent = accent;
    mainEl.style.borderBottomColor = s.title.accentColor;
    accentEl.style.fontSize = `${baseSize * 1.38}px`;
    t.append(mainEl, accentEl);
  } else {
    t.textContent = s.title.zh;
    t.style.fontFamily = TITLE_FONT_PREVIEW[s.title.font] || TITLE_FONT_PREVIEW['new-york'];
    t.style.fontSize = `${baseSize * 0.72}px`;
  }
  t.style.top = s.title.topPct + '%';
  t.style.color = '#ffffff';
  t.style.textShadow = s.title.preset === 'classic'
    ? `-2px -2px 0 ${oc}, 2px -2px 0 ${oc}, -2px 2px 0 ${oc}, 2px 2px 0 ${oc}, 0 2px 5px rgba(0,0,0,.5)`
    : '0 2px 10px rgba(0,0,0,.18)';
  t.style.pointerEvents = 'auto';
  t.classList.add('overlay-draggable');
  updateTitleOverlayVisibility();
  updateOverlaySelectionBox();
  updateMobileTitleChip();
  updateMobileSubsChip();
  renderTimeline();
}

function updateTitleOverlayVisibility() {
  const title = $('titleOverlay');
  const hasTitle = Boolean($('titleZh')?.value?.trim());
  const start = Math.max(0, Number(titleTiming.start) || 0);
  const end = Number.isFinite(titleTiming.end) ? titleTiming.end : timelineSourceDuration();
  const current = Number(video.currentTime) || 0;
  title.hidden = !hasTitle || current < start || current > end;
}

// ---------- drag-to-resize the title and subtitle overlays directly in the preview ----------
const OVERLAY_RESIZE_TARGETS = {
  title: {
    el: () => $('titleOverlay'), sliderId: 'titleSize',
    positionId: 'titleTop', posMin: 2, posMax: 60, posSign: 1, posScale: 1,
  },
  subtitle: {
    el: () => $('subOverlay'), sliderId: 'fontSize',
    positionId: 'positionPct', posMin: 0, posMax: 90, posSign: -1, posScale: 0.8,
  },
};

function updateOverlaySelectionBox() {
  const box = $('overlaySelectionBox');
  const config = OVERLAY_RESIZE_TARGETS[selectedOverlayKey];
  const target = config?.el();
  const hasSelection = Boolean(config && target && !target.hidden);
  document.body.classList.toggle('has-overlay-selection', hasSelection);
  if (hasSelection) {
    updateMobileContextChrome();
    // On desktop the selected-element panel docks inline under the preview, so
    // selecting something on canvas opens it directly (mobile keeps the explicit chip tap).
    if (window.innerWidth > 760) openSheet(selectedOverlayKey === 'title' ? 'titleSheet' : 'subsSheet');
  }
  if (!hasSelection) { box.hidden = true; return; }
  const frame = document.querySelector('.phone-frame');
  const frameRect = frame.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(target);
  const rect = range.getBoundingClientRect();
  if (!rect.width || !rect.height) { box.hidden = true; return; }
  box.hidden = false;
  box.style.left = `${rect.left - frameRect.left - 6}px`;
  box.style.top = `${rect.top - frameRect.top - 6}px`;
  box.style.width = `${rect.width + 12}px`;
  box.style.height = `${rect.height + 12}px`;
}

// One finger (or mouse) dragging the text body moves it. Works identically for
// touch/mouse/pen since Pointer Events + pointer capture unify all three —
// this avoids the flakiness of tracking two separate touches across elements.
function beginOverlayMove(key, event) {
  if (event.button !== undefined && event.button !== 0) return;
  const config = OVERLAY_RESIZE_TARGETS[key];
  const slider = $(config.positionId);
  const target = event.currentTarget;
  event.preventDefault();
  selectedOverlayKey = key;
  updateOverlaySelectionBox();
  const startValue = +slider.value;
  const startY = event.clientY;
  const frameRect = document.querySelector('.phone-frame').getBoundingClientRect();
  target.setPointerCapture(event.pointerId);
  function onMove(moveEvent) {
    const dyPct = ((moveEvent.clientY - startY) / frameRect.height) * 100;
    const next = Math.max(config.posMin, Math.min(config.posMax,
      Math.round(startValue + config.posSign * (dyPct / config.posScale))));
    if (+slider.value !== next) {
      slider.value = next;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  function onUp(upEvent) {
    target.releasePointerCapture(upEvent.pointerId);
    target.removeEventListener('pointermove', onMove);
    target.removeEventListener('pointerup', onUp);
    target.removeEventListener('pointercancel', onUp);
  }
  target.addEventListener('pointermove', onMove);
  target.addEventListener('pointerup', onUp);
  target.addEventListener('pointercancel', onUp);
}

// Dragging a corner handle resizes — each corner's outward direction maps to "bigger".
const HANDLE_DELTA = {
  tl: (dx, dy) => -(dx + dy),
  tr: (dx, dy) => dx - dy,
  bl: (dx, dy) => dy - dx,
  br: (dx, dy) => dx + dy,
};

function beginHandleResize(corner, event) {
  if (event.button !== undefined && event.button !== 0) return;
  if (!selectedOverlayKey) return;
  const config = OVERLAY_RESIZE_TARGETS[selectedOverlayKey];
  const slider = $(config.sliderId);
  const handle = event.currentTarget;
  event.preventDefault();
  event.stopPropagation();
  const startValue = +slider.value;
  const startX = event.clientX;
  const startY = event.clientY;
  handle.setPointerCapture(event.pointerId);
  function onMove(moveEvent) {
    const dx = moveEvent.clientX - startX;
    const dy = moveEvent.clientY - startY;
    const delta = HANDLE_DELTA[corner](dx, dy);
    const next = Math.max(0, Math.min(100, Math.round(startValue + delta / 2)));
    if (+slider.value !== next) {
      slider.value = next;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  function onUp(upEvent) {
    handle.releasePointerCapture(upEvent.pointerId);
    handle.removeEventListener('pointermove', onMove);
    handle.removeEventListener('pointerup', onUp);
    handle.removeEventListener('pointercancel', onUp);
  }
  handle.addEventListener('pointermove', onMove);
  handle.addEventListener('pointerup', onUp);
  handle.addEventListener('pointercancel', onUp);
}

$('titleOverlay').addEventListener('pointerdown', (event) => {
  event.stopPropagation();
  beginOverlayMove('title', event);
});
$('subOverlay').addEventListener('pointerdown', (event) => {
  event.stopPropagation();
  beginOverlayMove('subtitle', event);
});
document.querySelectorAll('.overlay-resize-handle').forEach((handle) => {
  handle.addEventListener('pointerdown', (event) => {
    event.stopPropagation();
    beginHandleResize(handle.dataset.corner, event);
  });
});
document.querySelector('.phone-frame').addEventListener('pointerdown', () => {
  if (!selectedOverlayKey) return;
  selectedOverlayKey = null;
  updateOverlaySelectionBox();
});

// ---------- mobile app-like editor (Words/Video tabs, chips, bottom sheets) ----------
let mobileTab = 'words';
let lastSubtitleMode = 'english';

const TITLE_STYLE_MAP = {
  serif: { preset: 'editorial-lime', font: 'didot' },
  bold: { preset: 'classic', font: 'georgia' },
  clean: { preset: 'classic', font: 'clean' },
};
const TITLE_STYLE_LABELS = { serif: 'Serif', bold: 'Bold', clean: 'Clean' };

function currentTitleStyleKey() {
  const preset = $('titlePreset').value;
  const font = $('titleFont').value;
  if (preset === 'editorial-lime') return 'serif';
  if (font === 'clean') return 'clean';
  return 'bold';
}

function subtitleSizeLabel(value) {
  const v = +value;
  if (v < 25) return 'Small';
  if (v < 55) return 'Med';
  if (v < 80) return 'Lrg';
  return 'XL';
}

function setMobileTab(tab) {
  mobileTab = tab;
  document.body.dataset.mobileTab = tab;
  document.querySelectorAll('.mobile-tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mobileTab === tab);
  });
  closeSheets();
  if (tab !== 'video') {
    selectedOverlayKey = null;
    updateOverlaySelectionBox();
  }
}
document.querySelectorAll('.mobile-tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => setMobileTab(btn.dataset.mobileTab));
});

$('mobileBackBtn')?.addEventListener('click', () => $('restartBtn').click());

$('showTimelineBtn')?.addEventListener('click', () => { $('timelinePanel').open = !$('timelinePanel').open; });
$('timelinePanel')?.addEventListener('toggle', () => {
  const panel = $('timelinePanel');
  $('showTimelineBtn')?.closest('.edit-summary')?.classList.toggle('timeline-open', panel.open);
  if ($('showTimelineBtn')) $('showTimelineBtn').firstChild.textContent = panel.open ? 'Hide timeline ' : 'Show timeline ';
});

function updateMobileAutoCutChip() {
  const chip = $('mobileAutoCutChip');
  const sub = $('mobileAutoCutSub');
  if (!chip || !sub) return;
  const on = $('removePauses').checked;
  chip.setAttribute('aria-pressed', String(on));
  const originalCount = segments.reduce((sum, segment) =>
    sum + `${segment.sourceText ?? ''}`.trim().split(/\s+/).filter(Boolean).length, 0);
  const keptCount = segments.reduce((sum, segment) =>
    sum + `${segment.text ?? ''}`.trim().split(/\s+/).filter(Boolean).length, 0);
  const removed = originalCount - keptCount;
  sub.textContent = removed > 0 ? `${removed} word${removed === 1 ? '' : 's'}` : (on ? 'On' : 'Off');
}
$('mobileAutoCutChip')?.addEventListener('click', () => {
  $('removePauses').checked = !$('removePauses').checked;
  $('removePauses').dispatchEvent(new Event('change', { bubbles: true }));
  updateMobileAutoCutChip();
});

function updateMobileTitleChip() {
  const sub = $('mobileTitleChipSub');
  if (!sub) return;
  const hasTitle = Boolean($('titleZh').value.trim());
  sub.textContent = hasTitle ? (TITLE_STYLE_LABELS[currentTitleStyleKey()] || 'Serif') : 'Add title';
}
$('mobileTitleChip')?.addEventListener('click', () => openSheet('titleSheet'));

function updateMobileSubsChip() {
  const chip = $('mobileSubsChip');
  const sub = $('mobileSubsChipSub');
  if (!chip || !sub) return;
  const on = $('subtitleMode').value !== 'none';
  chip.setAttribute('aria-pressed', String(on));
  sub.textContent = on ? 'On' : 'Off';
}
$('mobileSubsChip')?.addEventListener('click', () => openSheet('subsSheet'));

function updateMobileEndCardChip() {
  const chip = $('mobileEndCardChip');
  const sub = $('mobileEndCardChipSub');
  if (!chip || !sub) return;
  const endCard = components.find((item) => item.type === 'end-card');
  chip.setAttribute('aria-pressed', String(Boolean(endCard)));
  sub.textContent = endCard ? 'Added' : 'Add';
}
$('mobileEndCardChip')?.addEventListener('click', () => {
  let endCard = components.find((item) => item.type === 'end-card');
  if (!endCard) {
    addComponent('end-card');
    endCard = components.find((item) => item.type === 'end-card');
  } else {
    selectComponent(endCard.id);
  }
  updateMobileEndCardChip();
  const componentDetails = document.querySelector('.component-card');
  componentDetails.setAttribute('open', '');
  componentDetails.scrollIntoView({ behavior: 'smooth', block: 'center' });
});

// ---- bottom sheets ----
function openSheet(id) {
  $('mobileSheetBackdrop').hidden = false;
  document.querySelectorAll('.mobile-sheet').forEach((sheet) => { sheet.hidden = sheet.id !== id; });
  if (id === 'titleSheet') syncTitleSheetFromState();
  if (id === 'subsSheet') syncSubsSheetFromState();
}
function closeSheets() {
  $('mobileSheetBackdrop').hidden = true;
  document.querySelectorAll('.mobile-sheet').forEach((sheet) => { sheet.hidden = true; });
}
$('mobileSheetBackdrop')?.addEventListener('click', closeSheets);
document.querySelectorAll('[data-close-sheet]').forEach((btn) => btn.addEventListener('click', closeSheets));

// ---- title sheet ----
function syncTitleSheetFromState() {
  const text = $('titleZh').value.trim();
  $('sheetTitlePreview').textContent = text || 'Add a title to your video';
  $('sheetTitlePreview').hidden = false;
  $('sheetTitleInput').hidden = true;
  $('sheetTitleInput').value = $('titleZh').value;
  const key = currentTitleStyleKey();
  document.querySelectorAll('.sheet-style-btn').forEach((btn) =>
    btn.classList.toggle('selected', btn.dataset.titleStyle === key));
  $('sheetTitleSize').value = $('titleSize').value;
  $('sheetTitleSizeValue').textContent = `${$('titleSize').value}px`;
  if ($('sheetTitlePosition')) {
    $('sheetTitlePosition').value = $('titleTop').value;
    $('sheetTitlePositionValue').textContent = `${$('titleTop').value}%`;
  }
  document.querySelectorAll('#sheetTitleColorRow .sheet-swatch').forEach((swatch) => {
    swatch.classList.toggle('selected', swatch.dataset.color.toLowerCase() === $('titleAccentColor').value.toLowerCase());
  });
}
function revealTitleInput() {
  $('sheetTitlePreview').hidden = true;
  $('sheetTitleInput').hidden = false;
  $('sheetTitleInput').focus();
}
$('sheetTitlePreview')?.addEventListener('click', revealTitleInput);
$('sheetEditTitleBtn')?.addEventListener('click', revealTitleInput);
$('sheetTitleInput')?.addEventListener('input', () => {
  $('titleZh').value = $('sheetTitleInput').value;
  hasUnexportedWork = true;
  applyStylePreview();
});
$('sheetTitleInput')?.addEventListener('blur', syncTitleSheetFromState);
$('sheetRegenerateBtn')?.addEventListener('click', async () => {
  await generateAutoTitle();
  syncTitleSheetFromState();
});
document.querySelectorAll('.sheet-style-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const map = TITLE_STYLE_MAP[btn.dataset.titleStyle];
    if (!map) return;
    $('titlePreset').value = map.preset;
    $('titleFont').value = map.font;
    hasUnexportedWork = true;
    applyStylePreview();
    syncTitleSheetFromState();
  });
});
$('sheetTitleSize')?.addEventListener('input', () => {
  $('titleSize').value = $('sheetTitleSize').value;
  $('titleSize').dispatchEvent(new Event('input', { bubbles: true }));
  $('sheetTitleSizeValue').textContent = `${$('sheetTitleSize').value}px`;
});
$('sheetTitlePosition')?.addEventListener('input', () => {
  $('titleTop').value = $('sheetTitlePosition').value;
  $('titleTop').dispatchEvent(new Event('input', { bubbles: true }));
  $('sheetTitlePositionValue').textContent = `${$('sheetTitlePosition').value}%`;
});
document.querySelectorAll('#sheetTitleColorRow .sheet-swatch').forEach((swatch) => {
  swatch.addEventListener('click', () => {
    $('titleAccentColor').value = swatch.dataset.color;
    $('titleAccentColor').dispatchEvent(new Event('input', { bubbles: true }));
    syncTitleSheetFromState();
  });
});

// ---- subtitles sheet ----
function syncSubsSheetFromState() {
  const mode = $('subtitleMode').value;
  $('sheetBurnToggle').checked = mode !== 'none';
  if (mode !== 'none') lastSubtitleMode = mode;
  const label = mode === 'chinese' ? 'Chinese only' : mode === 'both' ? 'English + Chinese' : 'English only';
  $('sheetLanguageValue').textContent = label;
  $('sheetLanguageSelect').value = mode === 'none' ? lastSubtitleMode : mode;
  $('sheetSubsSize').value = $('fontSize').value;
  $('sheetSubsSizeValue').textContent = subtitleSizeLabel($('fontSize').value);
  if ($('sheetSubsPosition')) {
    $('sheetSubsPosition').value = $('positionPct').value;
    $('sheetSubsPositionValue').textContent = `${$('positionPct').value}%`;
  }
  document.querySelectorAll('#sheetSubsTextColorRow .sheet-swatch').forEach((swatch) => {
    swatch.classList.toggle('selected', swatch.dataset.color.toLowerCase() === $('subColor').value.toLowerCase());
  });
  document.querySelectorAll('#sheetSubsOutlineColorRow .sheet-swatch').forEach((swatch) => {
    swatch.classList.toggle('selected', swatch.dataset.color.toLowerCase() === $('outlineColor').value.toLowerCase());
  });
}
$('sheetBurnToggle')?.addEventListener('change', () => {
  if ($('sheetBurnToggle').checked) {
    $('subtitleMode').value = lastSubtitleMode || 'english';
  } else {
    if ($('subtitleMode').value !== 'none') lastSubtitleMode = $('subtitleMode').value;
    $('subtitleMode').value = 'none';
  }
  $('subtitleMode').dispatchEvent(new Event('input', { bubbles: true }));
  syncSubsSheetFromState();
});
$('sheetLanguageSelect')?.addEventListener('change', () => {
  lastSubtitleMode = $('sheetLanguageSelect').value;
  $('subtitleMode').value = $('sheetLanguageSelect').value;
  $('subtitleMode').dispatchEvent(new Event('input', { bubbles: true }));
  syncSubsSheetFromState();
});
$('sheetSubsSize')?.addEventListener('input', () => {
  $('fontSize').value = $('sheetSubsSize').value;
  $('fontSize').dispatchEvent(new Event('input', { bubbles: true }));
  $('sheetSubsSizeValue').textContent = subtitleSizeLabel($('sheetSubsSize').value);
});
$('sheetSubsPosition')?.addEventListener('input', () => {
  $('positionPct').value = $('sheetSubsPosition').value;
  $('positionPct').dispatchEvent(new Event('input', { bubbles: true }));
  $('sheetSubsPositionValue').textContent = `${$('sheetSubsPosition').value}%`;
});
document.querySelectorAll('#sheetSubsTextColorRow .sheet-swatch').forEach((swatch) => {
  swatch.addEventListener('click', () => {
    $('subColor').value = swatch.dataset.color;
    $('subColor').dispatchEvent(new Event('input', { bubbles: true }));
    syncSubsSheetFromState();
  });
});
document.querySelectorAll('#sheetSubsOutlineColorRow .sheet-swatch').forEach((swatch) => {
  swatch.addEventListener('click', () => {
    $('outlineColor').value = swatch.dataset.color;
    $('outlineColor').dispatchEvent(new Event('input', { bubbles: true }));
    syncSubsSheetFromState();
  });
});

// ---- floating contextual toolbar (Video tab, overlay selected) ----
function updateMobileContextChrome() {
  const label = $('mobileContextLabel');
  if (!label) return;
  if (selectedOverlayKey === 'title') {
    const start = titleTiming.start ?? 0;
    const end = Number.isFinite(titleTiming.end) ? titleTiming.end : timelineSourceDuration();
    label.textContent = `Title · ${fmtTime(start)}–${fmtTime(end)}`;
    if ($('titleSheetTimeRange')) $('titleSheetTimeRange').textContent = `at ${fmtTime(start)}–${fmtTime(end)}`;
    $('ctxStyleBtn').hidden = false;
    $('ctxStyleBtn').textContent = TITLE_STYLE_LABELS[currentTitleStyleKey()] || 'Serif';
    $('ctxSizeValue').textContent = $('titleSize').value;
    $('ctxColorDot').hidden = false;
    $('ctxColorDot').style.background = $('titleAccentColor').value;
  } else if (selectedOverlayKey === 'subtitle') {
    label.textContent = 'Subtitles';
    $('ctxStyleBtn').hidden = true;
    $('ctxSizeValue').textContent = $('fontSize').value;
    $('ctxColorDot').hidden = false;
    $('ctxColorDot').style.background = $('subColor').value;
  }
}
function stepContextSize(delta) {
  const sliderId = selectedOverlayKey === 'title' ? 'titleSize' : 'fontSize';
  const slider = $(sliderId);
  slider.value = Math.max(0, Math.min(100, +slider.value + delta));
  slider.dispatchEvent(new Event('input', { bubbles: true }));
}
$('ctxStyleBtn')?.addEventListener('click', () => { if (selectedOverlayKey === 'title') openSheet('titleSheet'); });
$('ctxColorDot')?.addEventListener('click', () => openSheet(selectedOverlayKey === 'title' ? 'titleSheet' : 'subsSheet'));
$('ctxMoreBtn')?.addEventListener('click', () => openSheet(selectedOverlayKey === 'title' ? 'titleSheet' : 'subsSheet'));
$('ctxSizeMinus')?.addEventListener('click', () => stepContextSize(-5));
$('ctxSizePlus')?.addEventListener('click', () => stepContextSize(5));

['fontSize', 'positionPct', 'subColor', 'outlineColor', 'subtitleMode', 'titleZh', 'titlePreset', 'titleAccent', 'titleAccentColor', 'titleFont', 'titleSize', 'titleTop'].forEach((id) =>
  $(id).addEventListener('input', () => { hasUnexportedWork = true; applyStylePreview(); })
);
$('autoTitleBtn')?.addEventListener('click', generateAutoTitle);
$('removePauses').addEventListener('change', refreshTimelinePlan);

// ---------- export ----------
let hasUnexportedWork = false;
const EXPORT_BTN_IDLE = $('exportBtn').innerHTML;
window.addEventListener('beforeunload', (event) => {
  if (!hasUnexportedWork) return;
  event.preventDefault();
  event.returnValue = '';
});

$('exportBtn').addEventListener('click', async () => {
  const btn = $('exportBtn');
  btn.disabled = true;
  btn.innerHTML = '<i class="ph ph-circle-notch ph-spin"></i> Exporting…';
  $('exportStatus').textContent = getStyle().removePauses
    ? 'Cutting pauses and rendering…'
    : 'Rendering video…';
  $('downloadLink').hidden = true;
  try {
    const res = await fetch(`/api/export/${jobId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ segments, images, emojis, components, style: getStyle() }),
    });
    if (!res.ok) throw new Error((await res.json()).error || 'export failed');
    $('exportStatus').textContent = 'Your edited video is ready.';
    const link = $('downloadLink');
    link.href = `/api/download/${jobId}`;
    link.hidden = false;
    hasUnexportedWork = false;
  } catch (err) {
    showError(err.message);
    $('exportStatus').textContent = '';
  } finally {
    btn.disabled = false;
    btn.innerHTML = EXPORT_BTN_IDLE;
  }
});

$('restartBtn').addEventListener('click', () => {
  if (hasUnexportedWork && !confirm('Start a new video? Your edits since the last export will be lost.')) return;
  hasUnexportedWork = false;
  jobId = null;
  segments = [];
  images = [];
  emojis = [];
  components = [];
  titleTiming = { start: 0, end: null };
  selectedComponentId = null;
  selectedOverlayKey = null;
  $('overlaySelectionBox').hidden = true;
  setMobileTab('words');
  video.pause();
  video.src = '';
  timelinePlan = null;
  $('durationSummary').hidden = true;
  $('downloadLink').hidden = true;
  $('exportStatus').textContent = '';
  $('titleZh').value = '';
  $('titleAccent').value = '';
  renderComponentList();
  updateComponentOverlay();
  updateMobileEndCardChip();
  history.replaceState(null, '', location.pathname);
  show('drop');
});

// ---------- helpers ----------
function show(section) {
  $('dropSection').hidden = section !== 'drop';
  $('progressSection').hidden = section !== 'progress';
  $('editorSection').hidden = section !== 'editor';
  document.body.dataset.view = section;
}

let errorTimer;
function showError(msg) {
  const el = $('errorBanner');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => (el.hidden = true), 8000);
}

const resumeJobId = new URLSearchParams(location.search).get('job');
if (resumeJobId) {
  jobId = resumeJobId;
  show('progress');
  $('progressStage').textContent = 'Restoring your project…';
  pollStatus();
}
