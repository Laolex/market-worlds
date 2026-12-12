/**
 * Which workspace section the sidebar should mark as current.
 *
 * The page scrolls as one document. A section counts as current once its top
 * has passed a reading line just below the sticky top bar. Some sections share
 * a row (experiments and trust sit side by side), so scrolling alone cannot
 * tell them apart; a section the user just chose from the sidebar stays
 * current until they scroll noticeably away from where that click left them.
 */
export const SECTION_IDS = ["overview", "market-canvas", "research-notes", "members", "experiments", "attestations"] as const;
export type SectionId = (typeof SECTION_IDS)[number];

/** Pixels below the viewport top used as the reading line (top bar plus a margin). */
export const READING_LINE = 160;
/** At the bottom, a section this close above the reading line still counts as current. */
export const BOTTOM_KEEP_PX = 200;
/** How far the user must scroll after a click before scrolling decides again. */
export const CLICK_HOLD_PX = 48;

export type SectionTop = { id: SectionId; top: number };

/**
 * The last section, in document order, whose top is at or above the reading
 * line. Overview when nothing has reached it. At the very bottom of the page
 * the last section in view wins instead, since it can never reach the line,
 * unless the section at the line is still near it (then it is plainly current).
 */
export function sectionAtScroll(
  tops: SectionTop[],
  options: { readingLine?: number; atBottom?: boolean; viewportHeight?: number } = {}
): SectionId {
  const line = options.readingLine ?? READING_LINE;
  const ordered = [...tops].sort((a, b) => a.top - b.top);
  let current: SectionId = "overview";
  let currentTop = Number.NEGATIVE_INFINITY;
  for (const section of ordered) {
    if (section.top <= line) { current = section.id; currentTop = section.top; }
  }
  const nearLine = current !== "overview" && currentTop >= line - BOTTOM_KEEP_PX;
  if (options.atBottom && options.viewportHeight !== undefined && !nearLine) {
    const inView = ordered.filter((s) => s.top < options.viewportHeight!);
    const last = inView[inView.length - 1];
    if (last && last.top > line) current = last.id;
  }
  return current;
}

/** Whether a sidebar choice should still win over scroll position. */
export function clickStillHolds(clickedAtScrollY: number | null, scrollY: number): boolean {
  return clickedAtScrollY !== null && Math.abs(scrollY - clickedAtScrollY) < CLICK_HOLD_PX;
}

export function isSectionId(value: string): value is SectionId {
  return (SECTION_IDS as readonly string[]).includes(value);
}
