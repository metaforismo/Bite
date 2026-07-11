export interface MacroEstimate {
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
}

/**
 * Reject internally contradictory model output before it reaches storage.
 * A symmetric 20% / 10 kcal tolerance covers label rounding and fiber without
 * letting the fixed allowance overwhelm small meals.
 */
export function assertMacroConsistency(value: MacroEstimate): void {
  const derived = 4 * value.protein + 4 * value.carbs + 9 * value.fat;
  const tolerance = Math.max(10, Math.max(value.kcal, derived) * 0.2);
  if (Math.abs(value.kcal - derived) > tolerance) {
    throw new Error("macro_energy_inconsistent");
  }
}
