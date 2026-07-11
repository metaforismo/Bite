import SwiftUI
import SwiftData

struct SmartAlarmSheet: View {
    @Bindable var router: BiteRouter

    @Environment(\.modelContext) private var modelContext

    @Query(sort: [SortDescriptor(\SDSmartAlarm.createdAt, order: .reverse)])
    private var existing: [SDSmartAlarm]

    @State private var wakeTime: Date = Self.defaultWakeTime()
    @State private var isSaving: Bool = false
    @State private var errorMessage: String?

    var body: some View {
        ModalSheetContainer(title: "Wake alarm", onClose: { router.closeModal() }) {
            ScrollView(showsIndicators: false) {
                VStack(spacing: 16) {
                    timePicker
                    Text("Bite schedules one notification at this time. Sleep-stage and Apple Watch triggering are not currently supported.")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.biteInkMuted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                        .background(card)
                    if let errorMessage {
                        Text(errorMessage)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(.biteRed)
                    }
                    saveButton
                    if let active = existing.first {
                        cancelExisting(active)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 24)
            }
            .frame(maxHeight: 540)
            .onAppear { hydrate() }
        }
    }

    private var timePicker: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Wake time")
                .font(.system(size: 11, weight: .heavy))
                .tracking(0.6)
                .foregroundStyle(.biteInkMuted)
            DatePicker("", selection: $wakeTime, displayedComponents: .hourAndMinute)
                .datePickerStyle(.wheel)
                .labelsHidden()
                .frame(maxHeight: 130)
        }
        .padding(14)
        .background(card)
    }

    private var saveButton: some View {
        Button(action: save) {
            HStack(spacing: 8) {
                if isSaving { ProgressView().tint(.white) }
                Text(existing.isEmpty ? "Schedule alarm" : "Replace alarm")
                    .font(.system(size: 16, weight: .heavy))
            }
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .background(Color.biteRingSleep, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(isSaving)
    }

    private func cancelExisting(_ alarm: SDSmartAlarm) -> some View {
        Button(role: .destructive) {
            Task {
                do {
                    try await CheckInService.shared.cancelSmartAlarm(alarm, in: modelContext)
                    router.closeModal()
                } catch {
                    errorMessage = error.localizedDescription
                }
            }
        } label: {
            Text("Cancel current alarm (\(alarm.formattedWakeTime))")
                .font(.system(size: 13, weight: .heavy))
                .foregroundStyle(.biteRed)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 12)
                .background(.biteRedTint, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private var card: some ShapeStyle {
        Color.white
    }

    private func hydrate() {
        if let active = existing.first {
            var comps = DateComponents()
            comps.hour = active.targetHour
            comps.minute = active.targetMinute
            wakeTime = Calendar.current.date(from: comps) ?? Self.defaultWakeTime()
        }
    }

    private func save() {
        let comps = Calendar.current.dateComponents([.hour, .minute], from: wakeTime)
        let hour = comps.hour ?? 7
        let minute = comps.minute ?? 0
        isSaving = true
        errorMessage = nil
        Task {
            do {
                _ = try await CheckInService.shared.scheduleWakeAlarm(
                    targetHour: hour,
                    targetMinute: minute,
                    in: modelContext
                )
                isSaving = false
                router.closeModal()
            } catch {
                isSaving = false
                errorMessage = error.localizedDescription
            }
        }
    }

    private static func defaultWakeTime() -> Date {
        var comps = DateComponents()
        comps.hour = 7
        comps.minute = 0
        return Calendar.current.date(from: comps) ?? Date()
    }
}
