// #6922 / #9389: single source of truth for the Responses-wire developer-head
// section join.
//
// The steady prepare path (lane-converters responses adapter) and the
// compress-loop round-2 rebuild (loop/adapter-responses.ts) both assemble the
// one outbound developer element from the same ordered sections — the flow-table
// system row first, then any forged compaction summaries this turn carries. They
// must not build the divider independently: the historical steady wire used
// "\n\n---\n\n" between sections, and a divergent join on the fold round forks
// the developer element at the note position, re-billing the upstream prefix
// cache from there (#6922 lesson). The module was dropped in #9376 when the head
// became a single table row; #9389 brings back a second section, so the
// separator returns to one place instead of being spelled at each call site.
export const RESPONSES_SYSTEM_SECTION_SEPARATOR = "\n\n---\n\n";

export function joinResponsesSystemSections(sections: readonly string[]): string {
    return sections.join(RESPONSES_SYSTEM_SECTION_SEPARATOR);
}
