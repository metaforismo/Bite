import { describe, expect, it } from "vitest";
import { ALL_TOOLS } from "../src/tools/registry";
import {
  projectionFitQuality,
  selectObservedLoggedPoints,
} from "../src/tools/predict";
import { assertMacroConsistency } from "../src/nutrition/macro-consistency";
import { civilDayKey } from "../src/tools/addFoodEntry";

describe("product truth contracts", () => {
  it("does not expose tools whose client execution or health outcome is not implemented", () => {
    const names = ALL_TOOLS.map((tool) => tool.name);
    expect(names).not.toContain("scheduleCheckIn");
    expect(names).not.toContain("analyzeImpactByTag");
  });

  it("requires seven actually logged days before projecting a nutrition trend", () => {
    const missingDays = Array.from({ length: 30 }, (_, index) => ({
      count: index < 6 ? 1 : 0,
      protein: index * 10,
    }));
    expect(() => selectObservedLoggedPoints(missingDays, "protein")).toThrow(
      "not_enough_logged_days"
    );

    const eligible = missingDays.map((day, index) =>
      index === 10 ? { ...day, count: 1 } : day
    );
    expect(selectObservedLoggedPoints(eligible, "protein")).toHaveLength(7);
  });

  it("reports the actual R² fit quality without an artificial confidence floor", () => {
    expect(projectionFitQuality(0.02)).toBe(0.02);
    expect(projectionFitQuality(-0.4)).toBe(0);
    expect(projectionFitQuality(1.4)).toBe(1);
  });

  it("rejects contradictory model-generated nutrition totals", () => {
    expect(() =>
      assertMacroConsistency({ kcal: 200, protein: 0, carbs: 0, fat: 100 })
    ).toThrow("macro_energy_inconsistent");
    expect(() =>
      assertMacroConsistency({ kcal: 420, protein: 30, carbs: 40, fat: 15 })
    ).not.toThrow();
    expect(() =>
      assertMacroConsistency({ kcal: 50, protein: 0, carbs: 0, fat: 0 })
    ).toThrow("macro_energy_inconsistent");
    expect(() =>
      assertMacroConsistency({ kcal: 0, protein: 0, carbs: 10, fat: 0 })
    ).toThrow("macro_energy_inconsistent");
    expect(() =>
      assertMacroConsistency({ kcal: 10, protein: 0, carbs: 10, fat: 0 })
    ).toThrow("macro_energy_inconsistent");
    expect(() =>
      assertMacroConsistency({ kcal: 0, protein: 0, carbs: 5, fat: 0 })
    ).toThrow("macro_energy_inconsistent");
  });

  it("stores the client civil date without applying Worker timezone", () => {
    expect(new Date(civilDayKey("2026-07-10")).toISOString()).toBe(
      "2026-07-10T00:00:00.000Z"
    );
    expect(new Date(civilDayKey("2026-07-11")).toISOString()).toBe(
      "2026-07-11T00:00:00.000Z"
    );
    expect(() => civilDayKey("2026-02-31")).toThrow("invalid_client_local_date");
  });

  it("accepts an explicit historical meal date and rejects ambiguous formats", () => {
    const tool = ALL_TOOLS.find((candidate) => candidate.name === "addFoodEntry");
    expect(tool).toBeDefined();
    expect(
      tool?.input.safeParse({ text: "breakfast yesterday", localDate: "2026-07-09" }).success
    ).toBe(true);
    expect(
      tool?.input.safeParse({ text: "breakfast yesterday", localDate: "07/09/2026" }).success
    ).toBe(false);
    expect(tool?.input.safeParse({ text: "breakfast yesterday" }).success).toBe(false);
  });
});
