function normalizeWord(word) {
  return word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
}

// Mutates segment.text while preserving segment.sourceText. The server uses
// that original/edited pair to turn deleted words into timestamped video cuts.
export function applyParagraphDeletionToSegments(segments, paragraph) {
  const sourceWords = segments.flatMap((segment, segmentIndex) =>
    `${segment.sourceText ?? segment.text}`.trim().split(/\s+/).filter(Boolean)
      .map((word) => ({ word, segmentIndex, normalized: normalizeWord(word) }))
  );
  const editedWords = paragraph.trim().split(/\s+/).filter(Boolean);
  const keptBySegment = segments.map(() => []);
  let cursor = 0;

  for (const editedWord of editedWords) {
    const target = normalizeWord(editedWord);
    let match = -1;
    for (let i = cursor; i < sourceWords.length; i++) {
      if (sourceWords[i].normalized === target) { match = i; break; }
    }
    if (match < 0) continue;
    const source = sourceWords[match];
    keptBySegment[source.segmentIndex].push(source.word);
    cursor = match + 1;
  }
  segments.forEach((segment, i) => { segment.text = keptBySegment[i].join(' '); });
  return segments;
}
