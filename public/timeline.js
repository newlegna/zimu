function normalizeWord(word) {
  return word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
}

export function retainedWordRuns(segment) {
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

export function retainedRunBounds(segment, run) {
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
        runIndex > 0 || segmentIndex > previous.segmentIndex + 1 ||
        run.startIndex > 0 || previous.endIndex < previous.sourceCount - 1
      );
      pieces.push({
        ...run, segmentIndex, cutBefore,
        ...retainedRunBounds(segment, run),
      });
    });
  });
  if (!pieces.length) return {
    intervals: [], outputDuration: 0, removedSeconds: sourceDuration,
    mapTime: () => 0, sourceTime: () => 0, overlaps: () => false,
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
  const sourceTime = (time) => {
    const outputTime = Math.max(0, Math.min(time, outputDuration));
    for (const interval of intervals) {
      if (outputTime <= interval.outputEnd) {
        return interval.start + Math.max(0, outputTime - interval.outputStart);
      }
    }
    return intervals[intervals.length - 1]?.end ?? 0;
  };
  return { intervals, outputDuration, removedSeconds: Math.max(0, sourceDuration - outputDuration), mapTime, sourceTime, overlaps };
}

export function playableSourceTime(plan, time, tolerance = 0.02) {
  if (!plan?.intervals?.length) return null;
  const inside = plan.intervals.find(
    (interval) => time >= interval.start - tolerance && time < interval.end - 0.015,
  );
  if (inside) return time;
  const next = plan.intervals.find((interval) => interval.start > time + 0.01);
  return next ? next.start + 0.005 : null;
}
