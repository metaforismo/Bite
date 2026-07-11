import Foundation
import SwiftData
import UserNotifications

/// Owns the app's persisted wake notification. Agent-scheduled recurring
/// check-ins remain disabled until their exact cadence can be registered,
/// edited, cancelled, and verified locally.
@MainActor
final class CheckInService {
    static let shared = CheckInService()
    private init() {}

    // MARK: - Wake Alarm

    /// Schedule one honest calendar alarm at the selected local time. Bite
    /// does not currently have a background sleep-stage trigger, so it must
    /// not schedule a window of speculative "light sleep" notifications.
    func scheduleWakeAlarm(
        targetHour: Int,
        targetMinute: Int,
        in context: ModelContext
    ) async throws -> SDSmartAlarm {
        // Keep the prior alarm active until the replacement has been accepted
        // by both UserNotifications and SwiftData.
        let existing = try context.fetch(FetchDescriptor<SDSmartAlarm>())

        // 2) Authorize notifications if needed.
        let center = UNUserNotificationCenter.current()
        let authorized = try await center.requestAuthorization(options: [.alert, .badge, .sound])
        guard authorized else { throw CocoaError(.userCancelled) }

        var comps = DateComponents()
        comps.hour = targetHour
        comps.minute = targetMinute
        let trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
        let id = UUID()
        let content = UNMutableNotificationContent()
        content.title = "Wake alarm"
        content.body = "It's your selected wake time."
        content.sound = .default
        content.userInfo = ["kind": "wake_alarm"]
        try await center.add(UNNotificationRequest(identifier: id.uuidString, content: content, trigger: trigger))

        // 4) Persist the alarm row with candidate IDs.
        let row = SDSmartAlarm(
            targetHour: targetHour,
            targetMinute: targetMinute,
            windowMinutes: 0,
            hapticIntensity: .progressive,
            savedToWatch: false,
            enabled: true,
            candidateAlarmIDs: [id]
        )
        context.insert(row)
        for old in existing { context.delete(old) }
        do {
            try context.save()
        } catch {
            center.removePendingNotificationRequests(withIdentifiers: [id.uuidString])
            context.rollback()
            throw error
        }
        let oldIDs = existing.flatMap(\.candidateAlarmIDs).map(\.uuidString)
        center.removePendingNotificationRequests(withIdentifiers: oldIDs)
        return row
    }

    func cancelSmartAlarm(_ alarm: SDSmartAlarm, in context: ModelContext) async throws {
        let ids = alarm.candidateAlarmIDs.map(\.uuidString)
        context.delete(alarm)
        try context.save()
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: ids)
    }
}
