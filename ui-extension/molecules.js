/**
 * RavenVault Archival Workbench UI Molecules (`v2.4`).
 *
 * Public barrel re-exporting all 39 UI molecule & client-Markdown primitives from `./ui/*.js`.
 */
export { fuzzyMatchText } from './ui/text-utils.js';
export {
    composeMarkdownNoteClient,
    estimateTokensClient,
    extractHeadingOutlineClient,
    fallbackParseYamlStrictClient,
    fallbackStringifyYamlClient,
    inspectMarkdownNoteClient,
} from './ui/markdown-client.js';
export {
    createAutocompleteListbox,
    createBadge,
    createButton,
    createChipEditor,
    createCodeCopyRow,
    createConfirmBar,
    createDisclosure,
    createFieldRow,
    createFileTrigger,
    createIcon,
    createInfoTipButton,
    createSectionHeader,
    createSegmentedModeBar,
    createStatusLine,
    decorateButton,
    renderHighlightedText,
    resolveEntityTypeIcon,
    setStatusLineState,
} from './ui/atoms.js';
export {
    createChangelogModalView,
    createCompilerSection,
    createEmptyStateCard,
    createImportToolbar,
    createOnboardingCard,
    createRetrievalPreview,
    createWalkthroughView,
} from './ui/drawer-molecules.js';
export { createEpisodicInspectorSection } from './ui/episodic-inspector.js';
export {
    createNotePropertiesPanel,
    createNoteReaderView,
    createNoteRow,
    createVaultActionsMenu,
    createVaultManagerWorkspace,
    getNotePinTooltip,
} from './ui/workbench-molecules.js';
