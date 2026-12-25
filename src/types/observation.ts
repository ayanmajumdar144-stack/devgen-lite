/** Structured, privacy-minimized crash or ANR summary extracted from Android logcat. */
export interface CrashDiagnosticSummary {
  incidentId: string;
  classification: 'JAVA_CRASH' | 'ANR' | 'NATIVE_CRASH' | 'CRASH_OR_ANR';
  logTimestamp?: string;
  exceptionType?: string;
  packageName?: string;
  stackFrames: string[];
  messageRedacted: boolean;
  rawExcerptIncluded: boolean;
}

/** Observed UI additions or Android OS crash evidence, without an action policy. */
export interface AnomalyAlert {
  type: 'UI_CHANGE' | 'APP_CRASH_OR_ANR';
  summary: string;
  details: string;
  diagnostic?: CrashDiagnosticSummary;
  visibleTexts?: string[];
  newElements?: string[];
}
