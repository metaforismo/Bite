import SwiftUI

struct AgeInputView: View {
    @Bindable var vm: OnboardingViewModel
    let onContinue: () -> Void

    var body: some View {
        OnboardingScaffold(
            iconSystemName: "calendar",
            iconColor: .biteBlue,
            title: "When were you born?",
            subtitle: "Used for age-based formulas. Bite syncs the calendar date securely so it can calculate your completed age at each measurement."
        ) {
            VStack(spacing: 8) {
                DatePicker(
                    "Date of birth",
                    selection: $vm.dateOfBirth,
                    in: allowedBirthDates,
                    displayedComponents: .date
                )
                .datePickerStyle(.wheel)
                .labelsHidden()
                .onChange(of: vm.dateOfBirth) { _, _ in updateAge() }

                Text("\(calculatedAge) years old")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(.biteInkMuted)
            }
        } primaryAction: {
            updateAge()
            onContinue()
        }
        .onAppear { updateAge() }
        .scrollDismissesKeyboard(.interactively)
    }

    private var allowedBirthDates: ClosedRange<Date> {
        let calendar = Calendar.current
        let oldest = calendar.date(byAdding: .year, value: -100, to: Date()) ?? .distantPast
        let youngest = calendar.date(byAdding: .year, value: -20, to: Date()) ?? Date()
        return oldest...youngest
    }

    private var calculatedAge: Int {
        Calendar.current.dateComponents([.year], from: vm.dateOfBirth, to: Date()).year ?? 0
    }

    private func updateAge() {
        vm.age = "\(calculatedAge)"
    }
}

#Preview {
    AgeInputView(vm: OnboardingViewModel(), onContinue: {})
}
