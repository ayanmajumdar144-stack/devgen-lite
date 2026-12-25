/** Additive response boundaries; detailed measurement provenance remains in each tool result. */
export const CLONING_EVIDENCE_BOUNDARIES = {
  motion: {
    evidenceKind: 'PIXEL_CHANGE_PROFILE_WITH_INFERRED_PRESETS',
    screenAssociation: 'NOT_VERIFIED',
    buildFreshness: 'NOT_VERIFIED',
    originalAnimationParameters: 'NOT_RECOVERED',
    finalFrameSettlement: 'NOT_VERIFIED',
    visualBehavioralParity: 'NOT_VERIFIED',
  },
} as const;

/** Point-of-use guidance, not a claim that all existing execution paths enforce these policies. */
export const OPERATIONAL_GUIDANCE = [
  'TASK AUTHORITY & EVIDENCE CONTRACT (agent workflow guidance, not a global tool lock):',
  'DevGen Lite is a pure stateless sensory-motor hardware bridge without operational modes, persistent topology, route memory or automatic frontier resume. Every interaction proceeds against verified live device state.',
  'Visibility is independent of app role: black_box uses live screen, hierarchy and available telemetry; white_box additionally uses authorized read-only source evidence. Source matches do not verify runtime behavior.',
  'Reference and target can have different visibility. Source availability does not grant device interaction or source editing authority. Target application source code is strictly read-only; implementation requires separate explicit user approval.',
  'Ownership: DevGen Lite collects live observations and dispatches requested interactions. The connected agent selects task scope, manages approvals, interprets evidence and performs authorized target implementation. DevGen Lite does not enforce external editor permissions.',
  'Execution Boundary: Missing/ambiguous targets fail explicitly. Contact delivery and completed steps do not independently verify the intended outcome.',
  'Gesture Contact Semantics: settle:false skips the post-contact observation, returning no settle verdict, no post-action observation and no Next Screen Elements, while a combined drift and crash health probe still runs and reports through driftAlert. settle:true reuses the tree the contact was aimed with as its settle baseline, so it adds no baseline dump.',
  'Chaining and Telemetry: coordinates observed in Next Screen Elements can be dispatched directly and avoid the pre-contact settled baseline read a label-targeted contact may pay. A launch-speed measurement force-stops the package, so it is never used inside an interaction flow.',
  'Terminal Read Economy: a settled contact already returns its settle verdict, its post-action observation and Next Screen Elements, so a fresh hierarchy read is owed only when that evidence is unconfirmed or the needed element falls outside the delivered window; explicitly requested visual evidence remains a separate capture.',
].join('\n');