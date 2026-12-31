/**
 * Memory Sleep / Consolidation & Contradiction Pruning Engine (`v2.0.0`).
 *
 * Public facade over `core/memory-consolidator/{markdown-safety,historical-section,contradictions,synthesis,runner}.mjs`.
 */
export {
    escapePromptTokens,
    HISTORICAL_END_MARKER,
    HISTORICAL_SECTION_HEADING,
    HISTORICAL_START_MARKER,
    inspectHumanAuthoredProtection,
    MAX_HISTORICAL_BULLETS_PER_NOTE,
} from './memory-consolidator/markdown-safety.mjs';
export {
    reconcileHistoricalSectionInMarkdown,
} from './memory-consolidator/historical-section.mjs';
export {
    buildContradictionCheckPrompt,
    CONTRADICTION_CHECK_SYSTEM_PROMPT,
    countContradictionEligibleEdges,
    detectDeterministicContradictions,
    EXCLUSIVE_PREDICATES,
    FUNCTIONAL_STATE_PREDICATES,
    parseContradictionCheckReply,
} from './memory-consolidator/contradictions.mjs';
export { CONSOLIDATE_PAGE_SYSTEM_PROMPT } from './memory-consolidator/synthesis.mjs';
export {
    consolidateMemory,
    finalizeMemoryConsolidation,
    prepareMemoryConsolidation,
} from './memory-consolidator/runner.mjs';
