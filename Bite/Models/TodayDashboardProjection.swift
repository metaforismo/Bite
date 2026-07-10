import Foundation

/// A single-pass, deterministic projection of the persisted records used by Today.
/// Keeping this work out of individual SwiftUI sections prevents every body update
/// from repeatedly filtering and converting the complete food history.
nonisolated struct TodayDashboardProjection: Equatable, Sendable {
    var todayEntries: [FoodEntry]
    var consumedKcal: Int
    var consumedProtein: Double
    var consumedCarbs: Double
    var consumedFat: Double
    var consumedFiber: Double
    var waterML: Double
    var kcalLast7Days: [Double]

    @MainActor
    init(
        foodEntries: [SDFoodEntry],
        waterEntries: [SDDrinkEntry],
        now: Date = Date(),
        calendar: Calendar = .current
    ) {
        let today = calendar.startOfDay(for: now)
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: today) ?? today
        let firstTrendDay = calendar.date(byAdding: .day, value: -6, to: today) ?? today

        var todayEntries: [FoodEntry] = []
        var consumedKcal = 0
        var consumedProtein = 0.0
        var consumedCarbs = 0.0
        var consumedFat = 0.0
        var consumedFiber = 0.0
        var kcalLast7Days = Array(repeating: 0.0, count: 7)

        for storedEntry in foodEntries where storedEntry.dayStart >= firstTrendDay && storedEntry.dayStart < tomorrow {
            let entryDay = calendar.startOfDay(for: storedEntry.dayStart)
            if let offset = calendar.dateComponents([.day], from: firstTrendDay, to: entryDay).day,
               kcalLast7Days.indices.contains(offset) {
                kcalLast7Days[offset] += Double(storedEntry.calories ?? 0)
            }

            guard entryDay == today else { continue }
            todayEntries.append(storedEntry.toStruct())
            consumedKcal += storedEntry.calories ?? 0
            consumedProtein += storedEntry.protein ?? 0
            consumedCarbs += storedEntry.carbs ?? 0
            consumedFat += storedEntry.fat ?? 0
            consumedFiber += storedEntry.fiber ?? 0
        }

        var waterML = 0.0
        for water in waterEntries where water.dayStart >= today && water.dayStart < tomorrow {
            waterML += water.volumeML ?? 0
        }

        self.todayEntries = todayEntries
        self.consumedKcal = consumedKcal
        self.consumedProtein = consumedProtein
        self.consumedCarbs = consumedCarbs
        self.consumedFat = consumedFat
        self.consumedFiber = consumedFiber
        self.waterML = waterML
        self.kcalLast7Days = kcalLast7Days
    }

    func nutritionProgress(goalKcal: Int) -> Double {
        guard goalKcal > 0 else { return 0 }
        return min(1, max(0, Double(consumedKcal) / Double(goalKcal)))
    }
}
