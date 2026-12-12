// Spec 0074: SURGE (1.5x at night, set by the clock) was removed, because binding value 5 forbids a
// price that moves on its own. A stored SURGE is read as BY_DISTANCE (getQuoteCalculationTypeSetting).
export enum EnumQuoteCalculationType {
  BY_DISTANCE = 'BY_DISTANCE',
  CUSTOM = 'CUSTOM',
}

export const QUOTE_CALCULATION_TYPE_TO_HUMAN: Record<EnumQuoteCalculationType, string> = {
  BY_DISTANCE: 'By distance',
  CUSTOM: '⚠ Random prices — DEVELOPMENT ONLY (ignores distance; randomises courier pay)',
}
