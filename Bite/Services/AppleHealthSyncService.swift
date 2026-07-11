import Foundation
import HealthKit
import SwiftData

nonisolated enum AppleHealthPermissionRequestState: String, Codable, Equatable, Sendable {
    case unavailable
    case shouldRequest
    case requestCompleted
    case unknown
}

nonisolated struct AppleHealthCategoryStatus: Identifiable, Codable, Equatable, Sendable {
    let id: String
    let title: String
    let lastReadableSampleAt: Date?
    let freshnessLimitHours: Int

    func detail(now: Date = Date(), permission: AppleHealthPermissionRequestState) -> String {
        if permission == .shouldRequest { return "Access has not been requested" }
        guard let lastReadableSampleAt else {
            return "No readable data — this can mean no samples or read access was not allowed"
        }
        let age = now.timeIntervalSince(lastReadableSampleAt)
        if age > TimeInterval(freshnessLimitHours * 3_600) {
            return "Last readable sample is stale: \(lastReadableSampleAt.formatted(date: .abbreviated, time: .shortened))"
        }
        return "Last readable sample \(lastReadableSampleAt.formatted(date: .abbreviated, time: .shortened))"
    }

    func isFresh(now: Date = Date()) -> Bool {
        guard let lastReadableSampleAt else { return false }
        return now.timeIntervalSince(lastReadableSampleAt) <= TimeInterval(freshnessLimitHours * 3_600)
    }
}

nonisolated struct AppleHealthSyncReport: Codable, Equatable, Sendable {
    let permissionRequestState: AppleHealthPermissionRequestState
    let lastSuccessfulSyncAt: Date?
    let categories: [AppleHealthCategoryStatus]
    let accepted: Int
    let duplicates: Int

    var readableCategoryCount: Int {
        categories.filter { $0.lastReadableSampleAt != nil }.count
    }
}

nonisolated enum AppleHealthSyncError: Error, LocalizedError, Equatable {
    case unavailable
    case authorizationNotRequested
    case observationRejected(conflicts: Int, invalid: Int)

    var errorDescription: String? {
        switch self {
        case .unavailable:
            return "Apple Health is not available on this device."
        case .authorizationNotRequested:
            return "Review Apple Health access before syncing."
        case .observationRejected(let conflicts, let invalid):
            return "Bite refused to advance Apple Health sync because \(conflicts) observations conflicted and \(invalid) were invalid."
        }
    }
}

/// Small, deterministic state machine behind the data-erasure boundary.
/// Tests can prove that an in-flight generation is invalidated and that no
/// replacement sync can start until the wipe explicitly reopens the gate.
@MainActor
final class AppleHealthSyncGenerationBarrier {
    private(set) var generation = 0
    private(set) var isBlockedForDataErase = false

    func start() throws -> Int {
        guard !isBlockedForDataErase else { throw CancellationError() }
        return generation
    }

    func validate(_ token: Int) throws {
        try Task.checkCancellation()
        guard !isBlockedForDataErase, token == generation else { throw CancellationError() }
    }

    func beginDataErase() {
        isBlockedForDataErase = true
        generation += 1
    }

    func endDataErase() {
        isBlockedForDataErase = false
    }
}

@MainActor
final class AppleHealthSyncService {
    static let shared = AppleHealthSyncService()

    private struct PersistedState: Codable {
        var lastSuccessfulSyncAt: Date?
        var lastSeenByKind: [String: Date] = [:]
    }

    private struct Descriptor {
        enum Gate { case always, steps, activeEnergy, workouts }
        let key: String
        let sampleType: HKSampleType
        let gate: Gate
    }

    private struct AnchoredPage {
        let added: [HKSample]
        let deleted: [HKDeletedObject]
        let anchor: HKQueryAnchor
    }

    private let store: HKHealthStore
    private let client: AppleHealthObservationClient
    private let defaults: UserDefaults
    private let stateKey = "bite_apple_health_sync_state_v1"
    private let anchorPrefix = "bite_apple_health_anchor_v1."
    private let initialLookbackDays = 42
    private let pageLimit = 500
    private var isSyncing = false
    private let generationBarrier = AppleHealthSyncGenerationBarrier()

    init(
        store: HKHealthStore = HKHealthStore(),
        client: AppleHealthObservationClient = .live(api: BiteAPIClient(auth: AuthService.shared)),
        defaults: UserDefaults = .standard
    ) {
        self.store = store
        self.client = client
        self.defaults = defaults
    }

    func report() async -> AppleHealthSyncReport {
        let state = loadState()
        return AppleHealthSyncReport(
            permissionRequestState: await permissionRequestState(),
            lastSuccessfulSyncAt: state.lastSuccessfulSyncAt,
            categories: categoryStatuses(from: state),
            accepted: 0,
            duplicates: 0
        )
    }

    func sync(profile: UserProfile) async throws -> AppleHealthSyncReport {
        guard HKHealthStore.isHealthDataAvailable() else { throw AppleHealthSyncError.unavailable }
        let generation = try generationBarrier.start()
        try generationBarrier.validate(generation)
        if isSyncing {
            while isSyncing {
                try generationBarrier.validate(generation)
                try await Task.sleep(for: .milliseconds(100))
            }
            try generationBarrier.validate(generation)
            return await report()
        }
        isSyncing = true
        defer { isSyncing = false }
        guard await permissionRequestState() != .shouldRequest else {
            throw AppleHealthSyncError.authorizationNotRequested
        }
        try generationBarrier.validate(generation)

        var state = loadState()
        var accepted = 0
        var duplicates = 0
        let syncDate = Date()

        for descriptor in descriptors where isEnabled(descriptor, profile: profile) {
            var anchor = loadAnchor(for: descriptor.key)
            repeat {
                let page = try await fetchPage(descriptor: descriptor, anchor: anchor)
                try generationBarrier.validate(generation)
                var observations: [HealthObservationInput] = []
                var candidates: [(key: String, observation: HealthObservationInput)] = []

                for sample in page.added {
                    guard let record = makeRecord(sample, descriptor: descriptor),
                          let candidate = AppleHealthObservationMapper.map(record, syncedAt: syncDate) else { continue }
                    let key = ledgerKey(descriptorKey: descriptor.key, externalID: candidate.externalId)
                    candidates.append((key, candidate))
                }
                let deletionKeys = page.deleted.map {
                    ledgerKey(descriptorKey: descriptor.key, id: $0.uuid)
                }
                var ledgerRows = try ledgerRows(for: candidates.map(\.key) + deletionKeys)
                for candidate in candidates {
                    observations.append(Self.reconciled(
                        candidate: candidate.observation,
                        previous: decodeLedgerObservation(ledgerRows[candidate.key])
                    ))
                }
                for key in deletionKeys {
                    if let original = decodeLedgerObservation(ledgerRows[key]) {
                        observations.append(original.deleted ? original : original.deletionRevision())
                    }
                }
                observations = Self.deduplicated(observations)

                for batch in observations.chunked(maxCount: 100) {
                    try generationBarrier.validate(generation)
                    let response = try await client.upload(batch)
                    try generationBarrier.validate(generation)
                    guard response.isSafeToAdvanceAnchor else {
                        throw AppleHealthSyncError.observationRejected(
                            conflicts: response.conflicts,
                            invalid: response.invalid
                        )
                    }
                    accepted += response.accepted
                    duplicates += response.duplicates
                }

                // Persist lineage before the anchor. A crash can then only
                // resend idempotent observations; it cannot lose tombstones.
                try generationBarrier.validate(generation)
                for observation in observations {
                    let key = ledgerKey(descriptorKey: descriptor.key, externalID: observation.externalId)
                    ledgerRows[key] = try saveLedgerObservation(
                        observation,
                        descriptorKey: descriptor.key,
                        key: key,
                        existing: ledgerRows[key]
                    )
                    guard !observation.deleted, observation.value != nil else { continue }
                    let previous = state.lastSeenByKind[observation.metric]
                    let observedAt = Date(timeIntervalSince1970: TimeInterval(observation.physicalEndAt) / 1_000)
                    state.lastSeenByKind[observation.metric] = max(previous ?? .distantPast, observedAt)
                }
                try generationBarrier.validate(generation)
                try BiteModelContainer.shared.mainContext.save()
                try generationBarrier.validate(generation)
                saveState(state)
                // An empty first query can mean read access was declined;
                // retaining a nil anchor lets a later permission change import
                // the truthful lookback instead of silently skipping it.
                if anchor != nil || !page.added.isEmpty || !page.deleted.isEmpty {
                    try generationBarrier.validate(generation)
                    try saveAnchor(page.anchor, for: descriptor.key)
                }
                anchor = page.anchor

                if page.added.count + page.deleted.count < pageLimit { break }
            } while true
        }

        try generationBarrier.validate(generation)
        state.lastSuccessfulSyncAt = syncDate
        saveState(state)
        return AppleHealthSyncReport(
            permissionRequestState: await permissionRequestState(),
            lastSuccessfulSyncAt: syncDate,
            categories: categoryStatuses(from: state),
            accepted: accepted,
            duplicates: duplicates
        )
    }

    /// Establishes an exclusive privacy boundary. New syncs fail closed and
    /// the caller returns only after the current generation has observed its
    /// invalidation and stopped writing local state.
    func beginDataEraseBarrier() async {
        generationBarrier.beginDataErase()
        while isSyncing {
            await Task.yield()
        }
    }

    func endDataEraseBarrier() {
        generationBarrier.endDataErase()
    }

    static func deduplicated(_ observations: [HealthObservationInput]) -> [HealthObservationInput] {
        var seen = Set<String>()
        return observations.filter { seen.insert($0.revisionKey).inserted }
    }

    /// HealthKit UUIDs are stable, while the Worker contract is immutable by
    /// revision. Exact replays must resend the byte-equivalent stored fact;
    /// corrections advance from the latest accepted revision.
    static func reconciled(
        candidate: HealthObservationInput,
        previous: HealthObservationInput?
    ) -> HealthObservationInput {
        guard let previous else { return candidate }
        var comparableCandidate = candidate
        var comparablePrevious = previous
        comparableCandidate.revision = 0
        comparablePrevious.revision = 0
        comparableCandidate.syncedAt = nil
        comparablePrevious.syncedAt = nil
        if comparableCandidate == comparablePrevious {
            return previous
        }
        var correction = candidate
        correction.revision = previous.revision + 1
        return correction
    }

    // MARK: - HealthKit query and conversion

    private func fetchPage(descriptor: Descriptor, anchor: HKQueryAnchor?) async throws -> AnchoredPage {
        let start = Calendar.current.date(byAdding: .day, value: -initialLookbackDays, to: Date())
        let predicate = anchor == nil ? start.map {
            HKQuery.predicateForSamples(withStart: $0, end: nil, options: [])
        } : nil
        return try await withCheckedThrowingContinuation { continuation in
            let query = HKAnchoredObjectQuery(
                type: descriptor.sampleType,
                predicate: predicate,
                anchor: anchor,
                limit: pageLimit
            ) { _, samples, deletedObjects, newAnchor, error in
                if let error {
                    continuation.resume(throwing: error)
                    return
                }
                guard let newAnchor else {
                    continuation.resume(throwing: AppleHealthSyncError.unavailable)
                    return
                }
                continuation.resume(returning: AnchoredPage(
                    added: samples ?? [],
                    deleted: deletedObjects ?? [],
                    anchor: newAnchor
                ))
            }
            store.execute(query)
        }
    }

    private func makeRecord(_ sample: HKSample, descriptor: Descriptor) -> AppleHealthSampleRecord? {
        let kindAndValue: (AppleHealthSampleKind, Double)?
        var providerFieldOverride: String?
        if let workout = sample as? HKWorkout {
            kindAndValue = (.workout, workout.duration)
            providerFieldOverride = "\(HKWorkoutType.workoutType().identifier).\(workout.workoutActivityType.rawValue)"
        } else if let category = sample as? HKCategorySample {
            let kind: AppleHealthSampleKind?
            switch category.value {
            case HKCategoryValueSleepAnalysis.asleepCore.rawValue: kind = .sleepCore
            case HKCategoryValueSleepAnalysis.asleepDeep.rawValue: kind = .sleepDeep
            case HKCategoryValueSleepAnalysis.asleepREM.rawValue: kind = .sleepREM
            case HKCategoryValueSleepAnalysis.awake.rawValue: kind = .sleepAwake
            default: kind = nil // in-bed/unspecified are not invented as a stage
            }
            kindAndValue = kind.map { ($0, category.endDate.timeIntervalSince(category.startDate) / 60) }
        } else if let quantity = sample as? HKQuantitySample,
                  let kind = quantityKind(for: descriptor.key),
                  let unit = unit(for: kind) {
            kindAndValue = (kind, quantity.quantity.doubleValue(for: unit))
        } else {
            kindAndValue = nil
        }
        guard let (kind, value) = kindAndValue else { return nil }

        let timeZoneIdentifier = (sample.metadata?[HKMetadataKeyTimeZone] as? String)
            .flatMap { TimeZone(identifier: $0)?.identifier }
        let wasUserEntered = sample.metadata?[HKMetadataKeyWasUserEntered] as? Bool ?? false
        let source = sample.sourceRevision.source
        let device = sample.device
        return AppleHealthSampleRecord(
            id: sample.uuid,
            kind: kind,
            startDate: sample.startDate,
            endDate: sample.endDate,
            value: value,
            sourceBundleIdentifier: source.bundleIdentifier,
            sourceName: source.name,
            sourceVersion: sample.sourceRevision.version,
            deviceModel: device?.model ?? device?.name,
            timeZoneIdentifier: timeZoneIdentifier,
            wasUserEntered: wasUserEntered,
            providerFieldOverride: providerFieldOverride
        )
    }

    private func quantityKind(for key: String) -> AppleHealthSampleKind? {
        AppleHealthSampleKind(rawValue: key)
    }

    private func unit(for kind: AppleHealthSampleKind) -> HKUnit? {
        switch kind {
        case .steps: return .count()
        case .activeEnergy: return .kilocalorie()
        case .heartRate, .restingHeartRate: return .count().unitDivided(by: .minute())
        case .hrvSDNN: return .secondUnit(with: .milli)
        case .respiratoryRate: return .count().unitDivided(by: .minute())
        case .oxygenSaturation, .bodyFat: return .percent()
        case .vo2Max:
            return HKUnit.literUnit(with: .milli)
                .unitDivided(by: .gramUnit(with: .kilo))
                .unitDivided(by: .minute())
        case .bodyTemperature, .basalBodyTemperature: return .degreeCelsius()
        case .weight: return .gramUnit(with: .kilo)
        default: return nil
        }
    }

    private var descriptors: [Descriptor] {
        let definitions: [(AppleHealthSampleKind, HKSampleType, Descriptor.Gate)] = [
            (.steps, HKQuantityType(.stepCount), .steps),
            (.activeEnergy, HKQuantityType(.activeEnergyBurned), .activeEnergy),
            (.heartRate, HKQuantityType(.heartRate), .always),
            (.restingHeartRate, HKQuantityType(.restingHeartRate), .always),
            (.hrvSDNN, HKQuantityType(.heartRateVariabilitySDNN), .always),
            (.respiratoryRate, HKQuantityType(.respiratoryRate), .always),
            (.oxygenSaturation, HKQuantityType(.oxygenSaturation), .always),
            (.vo2Max, HKQuantityType(.vo2Max), .always),
            (.bodyTemperature, HKQuantityType(.bodyTemperature), .always),
            (.basalBodyTemperature, HKQuantityType(.basalBodyTemperature), .always),
            (.weight, HKQuantityType(.bodyMass), .always),
            (.bodyFat, HKQuantityType(.bodyFatPercentage), .always),
        ]
        var result = definitions.map { definition in
            Descriptor(
                key: definition.0.rawValue,
                sampleType: definition.1,
                gate: definition.2
            )
        }
        result.append(Descriptor(
            key: "sleep",
            sampleType: HKCategoryType(.sleepAnalysis),
            gate: .always
        ))
        result.append(Descriptor(
            key: "workout",
            sampleType: HKObjectType.workoutType(),
            gate: .workouts
        ))
        return result
    }

    private func isEnabled(_ descriptor: Descriptor, profile: UserProfile) -> Bool {
        switch descriptor.gate {
        case .always: return true
        case .steps: return profile.healthReadSteps
        case .activeEnergy: return profile.healthReadBurnedCalories
        case .workouts: return profile.healthReadWorkouts
        }
    }

    // MARK: - Permission and persisted progress

    private func permissionRequestState() async -> AppleHealthPermissionRequestState {
        guard HKHealthStore.isHealthDataAvailable() else { return .unavailable }
        do {
            let status = try await store.statusForAuthorizationRequest(
                toShare: HealthKitService.writeTypes,
                read: HealthKitService.readTypes
            )
            switch status {
            case .shouldRequest: return .shouldRequest
            case .unnecessary: return .requestCompleted
            case .unknown: return .unknown
            @unknown default: return .unknown
            }
        } catch {
            return .unknown
        }
    }

    private func categoryStatuses(from state: PersistedState) -> [AppleHealthCategoryStatus] {
        [
            .init(id: "sleep_core", title: "Core sleep", lastReadableSampleAt: state.lastSeenByKind["sleep_core"], freshnessLimitHours: 36),
            .init(id: "sleep_deep", title: "Deep sleep", lastReadableSampleAt: state.lastSeenByKind["sleep_deep"], freshnessLimitHours: 36),
            .init(id: "sleep_rem", title: "REM sleep", lastReadableSampleAt: state.lastSeenByKind["sleep_rem"], freshnessLimitHours: 36),
            .init(id: "sleep_awake", title: "Awake sleep intervals", lastReadableSampleAt: state.lastSeenByKind["sleep_awake"], freshnessLimitHours: 36),
            .init(id: "hrv_sdnn", title: "HRV (Apple SDNN)", lastReadableSampleAt: state.lastSeenByKind["hrv_sdnn"], freshnessLimitHours: 72),
            .init(id: "resting_heart_rate", title: "Resting heart rate", lastReadableSampleAt: state.lastSeenByKind["resting_heart_rate"], freshnessLimitHours: 48),
            .init(id: "heart_rate", title: "Heart rate", lastReadableSampleAt: state.lastSeenByKind["heart_rate"], freshnessLimitHours: 24),
            .init(id: "respiratory_rate", title: "Respiratory rate", lastReadableSampleAt: state.lastSeenByKind["respiratory_rate"], freshnessLimitHours: 72),
            .init(id: "spo2", title: "Blood oxygen", lastReadableSampleAt: state.lastSeenByKind["spo2"], freshnessLimitHours: 72),
            .init(id: "vo2_max", title: "VO₂ max", lastReadableSampleAt: state.lastSeenByKind["vo2_max"], freshnessLimitHours: 24 * 30),
            .init(id: "body_temperature", title: "Body temperature", lastReadableSampleAt: state.lastSeenByKind["body_temperature"], freshnessLimitHours: 72),
            .init(id: "basal_body_temperature", title: "Basal body temperature", lastReadableSampleAt: state.lastSeenByKind["basal_body_temperature"], freshnessLimitHours: 72),
            .init(id: "steps", title: "Steps", lastReadableSampleAt: state.lastSeenByKind["steps"], freshnessLimitHours: 48),
            .init(id: "active_energy", title: "Active energy", lastReadableSampleAt: state.lastSeenByKind["active_energy"], freshnessLimitHours: 48),
            .init(id: "workout_duration", title: "Workouts", lastReadableSampleAt: state.lastSeenByKind["workout_duration"], freshnessLimitHours: 24 * 14),
            .init(id: "weight", title: "Weight", lastReadableSampleAt: state.lastSeenByKind["weight"], freshnessLimitHours: 24 * 30),
            .init(id: "body_fat", title: "Body fat", lastReadableSampleAt: state.lastSeenByKind["body_fat"], freshnessLimitHours: 24 * 30),
        ]
    }

    private func loadState() -> PersistedState {
        guard let data = defaults.data(forKey: stateKey),
              let state = try? JSONDecoder().decode(PersistedState.self, from: data) else {
            return PersistedState()
        }
        return state
    }

    private func saveState(_ state: PersistedState) {
        guard let data = try? JSONEncoder().encode(state) else { return }
        defaults.set(data, forKey: stateKey)
    }

    private func loadAnchor(for key: String) -> HKQueryAnchor? {
        guard let data = defaults.data(forKey: anchorPrefix + key) else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: data)
    }

    private func saveAnchor(_ anchor: HKQueryAnchor, for key: String) throws {
        let data = try NSKeyedArchiver.archivedData(withRootObject: anchor, requiringSecureCoding: true)
        defaults.set(data, forKey: anchorPrefix + key)
    }

    private func ledgerKey(descriptorKey: String, id: UUID) -> String {
        ledgerKey(descriptorKey: descriptorKey, externalID: id.uuidString.lowercased())
    }

    private func ledgerKey(descriptorKey: String, externalID: String) -> String {
        "\(descriptorKey)\u{0}\(externalID)"
    }

    private func decodeLedgerObservation(_ row: SDAppleHealthObservationLedger?) -> HealthObservationInput? {
        guard let row else { return nil }
        return Self.decodeLedgerObservationData(row.observationData)
    }

    static func decodeLedgerObservationData(_ data: Data) -> HealthObservationInput? {
        if let current = try? JSONDecoder().decode(HealthObservationInput.self, from: data) {
            return current
        }
        // PR15 added providerMetadata to the wire contract. Preserve revision
        // and deletion lineage from pre-PR15 ledgers by upgrading the local
        // payload in memory instead of treating an old row as a new sample.
        guard var object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["providerMetadata"] == nil else { return nil }
        object["providerMetadata"] = [String: Any]()
        guard let upgraded = try? JSONSerialization.data(withJSONObject: object) else { return nil }
        return try? JSONDecoder().decode(HealthObservationInput.self, from: upgraded)
    }

    private func ledgerRows(for keys: [String]) throws -> [String: SDAppleHealthObservationLedger] {
        guard !keys.isEmpty else { return [:] }
        let uniqueKeys = Array(Set(keys))
        let descriptor = FetchDescriptor<SDAppleHealthObservationLedger>(
            predicate: #Predicate { uniqueKeys.contains($0.key) }
        )
        let rows = try BiteModelContainer.shared.mainContext.fetch(descriptor)
        return Dictionary(uniqueKeysWithValues: rows.map { ($0.key, $0) })
    }

    private func saveLedgerObservation(
        _ observation: HealthObservationInput,
        descriptorKey: String,
        key: String,
        existing: SDAppleHealthObservationLedger?
    ) throws -> SDAppleHealthObservationLedger {
        let data = try JSONEncoder().encode(observation)
        if let existing {
            existing.descriptorKey = descriptorKey
            existing.externalID = observation.externalId
            existing.observationData = data
            return existing
        } else {
            let row = SDAppleHealthObservationLedger(
                key: key,
                descriptorKey: descriptorKey,
                externalID: observation.externalId,
                observationData: data
            )
            BiteModelContainer.shared.mainContext.insert(row)
            return row
        }
    }
}

nonisolated private extension Array {
    func chunked(maxCount: Int) -> [[Element]] {
        guard maxCount > 0 else { return [] }
        return stride(from: 0, to: count, by: maxCount).map {
            Array(self[$0..<Swift.min($0 + maxCount, count)])
        }
    }
}
