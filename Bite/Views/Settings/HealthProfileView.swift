import SwiftUI

struct HealthProfileView: View {
    @Bindable var vm: SettingsViewModel

    var body: some View {
        Form {
            Section("Identity") {
                Picker("Gender", selection: Bindable(vm).draftProfile.gender) {
                    Text("Not specified").tag(nil as Gender?)
                    ForEach(Gender.allCases, id: \.self) { gender in
                        Text(gender.displayName).tag(gender as Gender?)
                    }
                }
            }

            Section("Measurements") {
                DatePicker(
                    "Date of birth",
                    selection: birthDateBinding,
                    in: allowedBirthDates,
                    displayedComponents: .date
                )
                if vm.draftProfile.dateOfBirth == nil {
                    Label(
                        "Confirm the date above to enable age-at-measurement calculations. Bite will not infer a birthday from your age.",
                        systemImage: "exclamationmark.circle"
                    )
                    .font(.caption)
                    .foregroundStyle(.orange)
                    Button("Use this date") {
                        let confirmed = birthDateBinding.wrappedValue
                        birthDateBinding.wrappedValue = confirmed
                        vm.debounceSave()
                    }
                    .buttonStyle(.borderedProminent)
                }

                HStack {
                    Label("Height", systemImage: "ruler")
                    Spacer()
                    TextField("—", text: Binding(
                        get: { vm.draftProfile.heightCm.map { String(format: "%.0f", $0) } ?? "" },
                        set: { vm.draftProfile.heightCm = Double($0) }
                    ))
                    .keyboardType(.decimalPad)
                    .multilineTextAlignment(.trailing)
                    .frame(width: 60)
                    Text("cm")
                        .foregroundStyle(.secondary)
                        .font(.subheadline)
                }

                HStack {
                    Label("Weight", systemImage: "scalemass")
                    Spacer()
                    TextField("—", text: Binding(
                        get: { vm.draftProfile.weightKg.map { String(format: "%.1f", $0) } ?? "" },
                        set: { vm.draftProfile.weightKg = Double($0) }
                    ))
                    .keyboardType(.decimalPad)
                    .multilineTextAlignment(.trailing)
                    .frame(width: 60)
                    Text("kg")
                        .foregroundStyle(.secondary)
                        .font(.subheadline)
                }
            }

            Section("Activity level") {
                Picker("Activity", selection: Bindable(vm).draftProfile.activityLevel) {
                    Text("Not specified").tag(nil as ActivityLevel?)
                    ForEach(ActivityLevel.allCases, id: \.self) { level in
                        HStack {
                            Image(systemName: level.icon)
                            Text(level.displayName)
                        }
                        .tag(level as ActivityLevel?)
                    }
                }
                .pickerStyle(.inline)
            }
        }
        .navigationTitle("Health profile")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var birthDateBinding: Binding<Date> {
        Binding(
            get: {
                vm.draftProfile.dateOfBirth ??
                    Calendar.current.date(byAdding: .year, value: -(vm.draftProfile.age ?? 25), to: Date()) ?? Date()
            },
            set: { date in
                vm.draftProfile.dateOfBirth = date
                vm.draftProfile.age = Calendar.current.dateComponents([.year], from: date, to: Date()).year
            }
        )
    }

    private var allowedBirthDates: ClosedRange<Date> {
        let oldest = Calendar.current.date(byAdding: .year, value: -100, to: Date()) ?? .distantPast
        let youngest = Calendar.current.date(byAdding: .year, value: -20, to: Date()) ?? Date()
        return oldest...youngest
    }
}
