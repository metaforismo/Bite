import Foundation
import Testing
@testable import Bite

struct TodayDashboardProjectionTests {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }

    @MainActor
    @Test func projectionAggregatesTodayAndSevenDaysInOneStableShape() throws {
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 7, day: 10, hour: 12)))
        let today = makeFood(at: now, calories: 520, protein: 34, carbs: 41, fat: 22, fiber: 9)
        let yesterdayDate = try #require(calendar.date(byAdding: .day, value: -1, to: now))
        let yesterday = makeFood(at: yesterdayDate, calories: 400, protein: 20, carbs: 30, fat: 12, fiber: 4)
        let sevenDaysAgoDate = try #require(calendar.date(byAdding: .day, value: -7, to: now))
        let outsideWindow = makeFood(at: sevenDaysAgoDate, calories: 999, protein: 0, carbs: 0, fat: 0, fiber: 0)
        let water = SDDrinkEntry(kind: .water, volumeML: 750, timestamp: now)
        let oldWater = SDDrinkEntry(kind: .water, volumeML: 1000, timestamp: yesterdayDate)
        water.dayStart = calendar.startOfDay(for: now)
        oldWater.dayStart = calendar.startOfDay(for: yesterdayDate)

        let result = TodayDashboardProjection(
            foodEntries: [outsideWindow, yesterday, today],
            waterEntries: [oldWater, water],
            now: now,
            calendar: calendar
        )

        #expect(result.todayEntries.map(\.id) == [today.id])
        #expect(result.consumedKcal == 520)
        #expect(result.consumedProtein == 34)
        #expect(result.consumedCarbs == 41)
        #expect(result.consumedFat == 22)
        #expect(result.consumedFiber == 9)
        #expect(result.waterML == 750)
        #expect(result.kcalLast7Days == [0, 0, 0, 0, 0, 400, 520])
        #expect(result.nutritionProgress(goalKcal: 2_000) == 0.26)
    }

    @MainActor
    @Test func projectionUsesCalendarDayBoundariesAndClampsProgress() throws {
        let now = try #require(calendar.date(from: DateComponents(year: 2026, month: 7, day: 10, hour: 0, minute: 5)))
        let previousDay = try #require(calendar.date(byAdding: .minute, value: -10, to: now))
        let entry = makeFood(at: previousDay, calories: 3_000, protein: 0, carbs: 0, fat: 0, fiber: 0)

        let result = TodayDashboardProjection(foodEntries: [entry], waterEntries: [], now: now, calendar: calendar)

        #expect(result.todayEntries.isEmpty)
        #expect(result.consumedKcal == 0)
        #expect(result.kcalLast7Days[5] == 3_000)
        #expect(result.nutritionProgress(goalKcal: 0) == 0)

        let todayResult = TodayDashboardProjection(
            foodEntries: [makeFood(at: now, calories: 3_000, protein: 0, carbs: 0, fat: 0, fiber: 0)],
            waterEntries: [],
            now: now,
            calendar: calendar
        )
        #expect(todayResult.nutritionProgress(goalKcal: 2_000) == 1)
    }

    @MainActor
    private func makeFood(
        at date: Date,
        calories: Int,
        protein: Double,
        carbs: Double,
        fat: Double,
        fiber: Double
    ) -> SDFoodEntry {
        let stored = SDFoodEntry(entry: FoodEntry(
            text: "Test meal",
            nutrition: NutritionInfo(
                calories: calories,
                protein: protein,
                carbs: carbs,
                fat: fat,
                fiber: fiber
            ),
            createdAt: date
        ))
        stored.dayStart = calendar.startOfDay(for: date)
        return stored
    }
}
