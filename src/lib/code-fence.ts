/**
 * Markdown code fences (```` ``` ```` / `~~~`) in authored prose: the minimal
 * manual strips them, and lint checks that `options.verbatim` has one to keep.
 */

export const FENCE_MARKERS = ['```', '~~~'] as const;
export type FenceMarker = (typeof FENCE_MARKERS)[number];

/** The marker of a Markdown fence line (```lang, ``` or ~~~), if it is one. */
export function fenceMarker(line: string): FenceMarker | undefined {
  const trimmed = line.trimStart();
  return FENCE_MARKERS.find((m) => trimmed.startsWith(m));
}

/** A bare closing fence: the marker alone on its line. */
export function closesFence(line: string, marker: FenceMarker): boolean {
  return line.trim() === marker;
}

/**
 * Line indexes of every MATCHED fence pair (an opener followed by a bare
 * closer of the same marker). An opener without a closer is content.
 */
function fencePairLines(lines: string[]): Set<number> {
  // nextClose[marker][i]: the first bare `marker` line after line i, or -1.
  // Built in one backward pass so the pairing below stays linear.
  const nextClose = { '```': [] as number[], '~~~': [] as number[] };
  for (const marker of FENCE_MARKERS) {
    let found = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      nextClose[marker][i] = found;
      if (closesFence(lines[i], marker)) found = i;
    }
  }
  const pairs = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const marker = fenceMarker(lines[i]);
    const close = marker ? nextClose[marker][i] : -1;
    if (close === -1) continue;
    pairs.add(i);
    pairs.add(close);
    i = close;
  }
  return pairs;
}

/** Lines of `text` with every matched fence pair removed; the code is kept. */
export function stripFencePairs(text: string): string[] {
  const lines = text.split('\n');
  const drop = fencePairLines(lines);
  return lines.filter((_, i) => !drop.has(i));
}

/** Does `text` hold at least one matched fence pair (a fenced block)? */
export function hasFencedBlock(text: string | undefined): boolean {
  return !!text && fencePairLines(text.split('\n')).size > 0;
}
