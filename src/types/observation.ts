/** Observed UI additions or Android OS crash evidence, without an action policy. */
export interface AnomalyAlert {
  type: 'UI_CHANGE' | 'APP_CRASH_OR_ANR';
  summary: string;
  details: string;
  visibleTexts?: string[];
  newElements?: string[];
}
