import { randomUUID } from 'node:crypto';
import type { ScreenContext } from '../../types/device.js';

export type InspectionMeasurement =
  | { status: 'NOT_REQUESTED' | 'UNAVAILABLE'; data: null; reason: string }
  | { status: 'AVAILABLE'; data: object; reason: null };

const hierarchySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['source', 'capturedAt', 'captureTimeStatus', 'freshness', 'settling'],
  oneOf: [
    { properties: { capturedAt: { type: 'number', minimum: 0 }, captureTimeStatus: { const: 'HOST_READ_COMPLETED' } } },
    { properties: { capturedAt: { type: 'null' }, captureTimeStatus: { const: 'UNAVAILABLE' } } },
  ],
  properties: {
    source: { const: 'DEVICE_HIERARCHY' },
    capturedAt: { type: ['number', 'null'] },
    captureTimeStatus: { enum: ['HOST_READ_COMPLETED', 'UNAVAILABLE'] },
    freshness: { const: 'NOT_VERIFIED' },
    settling: { enum: ['SETTLED', 'STILL_SETTLING', 'NOT_MEASURED'] },
    settleEvidence: { enum: ['BASELINE_MATCHED_IMMEDIATELY', 'CONSECUTIVE_DUMPS_AGREED', 'SINGLE_CHANGE_AFTER_400MS', 'BUDGET_EXHAUSTED'] },
    readProvenance: { enum: ['LIVE_READ', 'REUSED_SETTLED_READ'] },
  },
};

const measurementSchema = {
  type: 'object', additionalProperties: false, required: ['status', 'data', 'reason'],
  properties: {
    status: { enum: ['NOT_REQUESTED', 'UNAVAILABLE', 'AVAILABLE'] },
    data: { type: ['object', 'null'], additionalProperties: true },
    reason: { type: ['string', 'null'] },
  },
  oneOf: [
    { properties: { status: { const: 'AVAILABLE' }, data: { type: 'object' }, reason: { type: 'null' } } },
    { properties: { status: { enum: ['NOT_REQUESTED', 'UNAVAILABLE'] }, data: { type: 'null' }, reason: { type: 'string' } } },
  ],
};

export const INSPECTION_OUTPUT_SCHEMA = {
  type: 'object' as const, additionalProperties: false,
  required: ['schemaVersion', 'observationId', 'generatedAt', 'deviceSerial', 'identity', 'hierarchy', 'boundaries', 'measurements', 'reportSections'],
  properties: {
    schemaVersion: { const: 1 }, observationId: { type: 'string', minLength: 1 },
    generatedAt: { type: 'number' }, deviceSerial: { type: 'string', minLength: 1 },
    identity: {
      type: 'object', additionalProperties: false,
      required: ['packageName', 'treePackage', 'activityName', 'consistent', 'targetPackage', 'targetMatch'],
      properties: {
        packageName: { type: 'string' }, treePackage: { type: 'string' }, activityName: { type: 'string' },
        consistent: { type: 'boolean' }, targetPackage: { type: 'string' },
        targetMatch: { enum: ['MATCH', 'MISMATCH', 'UNCONFIRMED'] },
      },
    },
    hierarchy: hierarchySchema,
    boundaries: { type: 'array', items: { type: 'string' } },
    measurements: {
      type: 'object', additionalProperties: false,
      required: ['hierarchyDerived', 'contactHistory', 'sourceTextMatches', 'keyboard', 'icons', 'layoutShift'],
      properties: Object.fromEntries(['hierarchyDerived', 'contactHistory', 'sourceTextMatches', 'keyboard', 'icons', 'layoutShift'].map(key => [key, measurementSchema])),
    },
    reportSections: { type: 'array', items: { type: 'string' } },
  },
};

export function createInspectionEvidence(
  serial: string, context: ScreenContext, targetPackage: string,
  measurements: Record<'hierarchyDerived' | 'contactHistory' | 'sourceTextMatches' | 'keyboard' | 'icons' | 'layoutShift', InspectionMeasurement>,
  reportSections: string[]
) {
  const generatedAt = Date.now();
  const timestamp = context.hierarchyCapturedAt;
  const capturedAt = typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp >= 0 && timestamp <= generatedAt ? timestamp : null;
  const reusedReadBoundary = context.readProvenance === 'REUSED_SETTLED_READ'
    ? [`Hierarchy provenance: REUSED_SETTLED_READ — this tree is a settled read from this session, reused instead of a second device dump${capturedAt === null ? '' : ` (read completed ${generatedAt - capturedAt}ms before this evidence)`}. A live change that landed after that read is not observed here.`]
    : [];
  return {
    schemaVersion: 1, observationId: randomUUID(), generatedAt, deviceSerial: serial,
    identity: {
      packageName: context.foregroundPackage, treePackage: context.treePackage, activityName: context.foregroundActivity,
      consistent: context.consistent, targetPackage,
      targetMatch: !context.consistent || !targetPackage || !context.foregroundPackage ? 'UNCONFIRMED'
        : targetPackage === context.foregroundPackage ? 'MATCH' : 'MISMATCH',
    },
    hierarchy: {
      source: 'DEVICE_HIERARCHY', capturedAt, captureTimeStatus: capturedAt === null ? 'UNAVAILABLE' : 'HOST_READ_COMPLETED',
      freshness: 'NOT_VERIFIED', settling: context.settled === undefined ? 'NOT_MEASURED' : context.settled ? 'SETTLED' : 'STILL_SETTLING',
      // A bridge read that does not declare reuse is a fresh dump, so absence is reported as LIVE_READ instead of undefined.
      readProvenance: context.readProvenance === 'REUSED_SETTLED_READ' ? 'REUSED_SETTLED_READ' : 'LIVE_READ',
      settleEvidence: context.settleEvidence,
    },
    boundaries: [
      'Observation boundary: HOST_READ_COMPLETED is host hierarchy-read completion, not device render time. Defect, compliance and intended user outcome: NOT_VERIFIED.',
      ...reusedReadBoundary,
    ],
    measurements, reportSections,
  };
}

export function formatInspectionEvidence(evidence: ReturnType<typeof createInspectionEvidence>): string {
  const parts: string[] = [];

  // 1. Identity & Active Window at top
  const id = evidence.identity;
  const pkgInfo = id.packageName ? `${id.packageName}${id.activityName ? `/${id.activityName}` : ''}` : 'Unknown';
  const targetMismatch = id.targetMatch !== 'MATCH' ? ` [Target: ${id.targetPackage || 'None'} (${id.targetMatch})]` : '';
  parts.push(`📱 **Active App:** \`${pkgInfo}\`${targetMismatch}`);

  // 2. Boundaries & Provenance
  if (evidence.boundaries && evidence.boundaries.length > 0) {
    parts.push(evidence.boundaries.map((b) => `> 🛡️ ${b}`).join('\n>\n'));
  }

  // 3. HierarchyDerived Clickables, Inputs & Texts
  const hierarchyDerived = evidence.measurements.hierarchyDerived;
  if (hierarchyDerived.status === 'AVAILABLE' && hierarchyDerived.data) {
    const data = hierarchyDerived.data as {
      inspection?: {
        clickables?: Array<{
          label: string;
          center: { x: number; y: number };
          bounds?: { left: number; top: number; right: number; bottom: number };
          resourceIdSuffix?: string;
        }>;
        totalClickables?: number;
        inputs?: Array<{
          label: string;
          center: { x: number; y: number };
          bounds?: { left: number; top: number; right: number; bottom: number };
          resourceIdSuffix?: string;
        }>;
        totalInputs?: number;
        texts?: string[];
        totalTexts?: number;
      };
    };

    const insp = data.inspection;
    if (insp) {
      if (insp.clickables && insp.clickables.length > 0) {
        const total = insp.totalClickables ?? insp.clickables.length;
        const more = total > insp.clickables.length ? ` (showing ${insp.clickables.length} of ${total}; pass verbose: true to see all)` : ` (${insp.clickables.length})`;
        const clickLines = [`🔘 **Clickable Elements${more}:**`];
        for (const c of insp.clickables) {
          const res = c.resourceIdSuffix ? ` [${c.resourceIdSuffix}]` : '';
          const b = c.bounds ? ` [${c.bounds.left},${c.bounds.top},${c.bounds.right},${c.bounds.bottom}]` : '';
          clickLines.push(`- "${c.label}" @ (${c.center.x}, ${c.center.y})${res}${b}`);
        }
        parts.push(clickLines.join('\n'));
      }

      if (insp.inputs && insp.inputs.length > 0) {
        const total = insp.totalInputs ?? insp.inputs.length;
        const more = total > insp.inputs.length ? ` (showing ${insp.inputs.length} of ${total}; pass verbose: true to see all)` : ` (${insp.inputs.length})`;
        const inputLines = [`📝 **Editable Inputs${more}:**`];
        for (const inp of insp.inputs) {
          const res = inp.resourceIdSuffix ? ` [${inp.resourceIdSuffix}]` : '';
          const b = inp.bounds ? ` [${inp.bounds.left},${inp.bounds.top},${inp.bounds.right},${inp.bounds.bottom}]` : '';
          inputLines.push(`- [${inp.label}] @ (${inp.center.x}, ${inp.center.y})${res}${b}`);
        }
        parts.push(inputLines.join('\n'));
      }

      if (insp.texts && insp.texts.length > 0) {
        const total = insp.totalTexts ?? insp.texts.length;
        const more = total > insp.texts.length ? ` (+${total - insp.texts.length} more visible texts; pass allTexts: true to see all)` : '';
        parts.push(`📄 **Visible Text (${total})${more}:**\n${insp.texts.map((t) => `"${t}"`).join(', ')}`);
      }
    }
  }

  // 4. Report sections (tree architecture, ergonomics, keyboard, radar, scroll areas), skipping duplicate headers
  if (evidence.reportSections && evidence.reportSections.length > 0) {
    for (const section of evidence.reportSections) {
      if (
        section.startsWith('📱 Active App:') ||
        section.startsWith('🔘 Clickable Elements') ||
        section.startsWith('📝 Editable Inputs') ||
        section.startsWith('📄 Visible Text')
      ) {
        continue;
      }
      parts.push(section);
    }
  }

  return parts.join('\n\n');
}