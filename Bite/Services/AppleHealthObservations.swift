import Foundation
import HealthKit

nonisolated struct HealthObservationInput: Codable, Equatable, Sendable {
    var provider: String
    var sourceFamily: String
    var sourceOriginId: String
    var sourceApp: String
    var deviceModel: String?
    var recordingMethod: String
    var providerField: String
    var measurementProtocol: String
    var measurementWindowSeconds: Int?
    var physiologicalContext: String
    var providerAlgorithmVersion: String?
    var externalId: String
    var revision: Int
    var metric: String
    var statistic: String
    var value: Double?
    var unit: String
    var granularity: String
    var physicalStartAt: Int64
    var physicalEndAt: Int64
    var timeZoneStartId: String?
    var timeZoneEndId: String?
    var localOffsetStartMinutes: Int
    var localOffsetEndMinutes: Int
    var civilDate: String
    var capturedAt: Int64
    var syncedAt: Int64?
    var sampleCount: Int?
    var expectedSampleCount: Int?
    var missingReason: String?
    var deleted: Bool
    var qualityFlags: [String]
    var providerMetadata: [String: HealthObservationMetadataValue]

    var revisionKey: String {
        "\(provider)\u{0}\(externalId)\u{0}\(providerField)\u{0}\(revision)"
    }

    func deletionRevision() -> Self {
        var copy = self
        copy.revision = max(1, revision + 1)
        copy.value = nil
        copy.missingReason = "deleted"
        copy.deleted = true
        copy.syncedAt = Int64(Date().timeIntervalSince1970 * 1_000)
        return copy
    }
}

nonisolated struct HealthObservationBatchResponse: Decodable, Equatable, Sendable {
    struct Item: Decodable, Equatable, Sendable {
        let index: Int
        let status: String
    }

    let accepted: Int
    let duplicates: Int
    let conflicts: Int
    let invalid: Int
    let results: [Item]

    var isSafeToAdvanceAnchor: Bool {
        results.count == accepted + duplicates + conflicts + invalid &&
        conflicts == 0 && invalid == 0 && results.allSatisfy {
            $0.status == "accepted" || $0.status == "duplicate"
        }
    }
}

nonisolated struct AppleHealthObservationClient: Sendable {
    var upload: @Sendable ([HealthObservationInput]) async throws -> HealthObservationBatchResponse

    static func live(api: BiteAPIClient) -> Self {
        Self { observations in
            struct Body: Encodable { let observations: [HealthObservationInput] }
            return try await api.post("/v1/health-observations", body: Body(observations: observations))
        }
    }
}

/// A Sendable, HealthKit-independent sample representation. Keeping mapping
/// pure makes source, timezone, zero-value and deletion behavior unit-testable.
nonisolated struct AppleHealthSampleRecord: Equatable, Sendable {
    var id: UUID
    var kind: AppleHealthSampleKind
    var startDate: Date
    var endDate: Date
    var value: Double
    var sourceBundleIdentifier: String
    var sourceName: String
    var sourceVersion: String?
    var deviceModel: String?
    var timeZoneIdentifier: String?
    var wasUserEntered: Bool
    var providerFieldOverride: String? = nil
}

nonisolated enum AppleHealthSampleKind: String, Codable, CaseIterable, Sendable {
    case steps
    case activeEnergy
    case heartRate
    case restingHeartRate
    case hrvSDNN
    case respiratoryRate
    case oxygenSaturation
    case vo2Max
    case bodyTemperature
    case basalBodyTemperature
    case weight
    case bodyFat
    case sleepCore
    case sleepDeep
    case sleepREM
    case sleepAwake
    case workout

    var providerField: String {
        switch self {
        case .steps: return HKQuantityTypeIdentifier.stepCount.rawValue
        case .activeEnergy: return HKQuantityTypeIdentifier.activeEnergyBurned.rawValue
        case .heartRate: return HKQuantityTypeIdentifier.heartRate.rawValue
        case .restingHeartRate: return HKQuantityTypeIdentifier.restingHeartRate.rawValue
        case .hrvSDNN: return HKQuantityTypeIdentifier.heartRateVariabilitySDNN.rawValue
        case .respiratoryRate: return HKQuantityTypeIdentifier.respiratoryRate.rawValue
        case .oxygenSaturation: return HKQuantityTypeIdentifier.oxygenSaturation.rawValue
        case .vo2Max: return HKQuantityTypeIdentifier.vo2Max.rawValue
        case .bodyTemperature: return HKQuantityTypeIdentifier.bodyTemperature.rawValue
        case .basalBodyTemperature: return HKQuantityTypeIdentifier.basalBodyTemperature.rawValue
        case .weight: return HKQuantityTypeIdentifier.bodyMass.rawValue
        case .bodyFat: return HKQuantityTypeIdentifier.bodyFatPercentage.rawValue
        case .sleepCore, .sleepDeep, .sleepREM, .sleepAwake:
            return HKCategoryTypeIdentifier.sleepAnalysis.rawValue
        case .workout: return HKWorkoutType.workoutType().identifier
        }
    }

    var metric: String {
        switch self {
        case .steps: return "steps"
        case .activeEnergy: return "active_energy"
        case .heartRate: return "heart_rate"
        case .restingHeartRate: return "resting_heart_rate"
        case .hrvSDNN: return "hrv_sdnn"
        case .respiratoryRate: return "respiratory_rate"
        case .oxygenSaturation: return "spo2"
        case .vo2Max: return "vo2_max"
        case .bodyTemperature: return "body_temperature"
        case .basalBodyTemperature: return "basal_body_temperature"
        case .weight: return "weight"
        case .bodyFat: return "body_fat"
        case .sleepCore: return "sleep_core"
        case .sleepDeep: return "sleep_deep"
        case .sleepREM: return "sleep_rem"
        case .sleepAwake: return "sleep_awake"
        case .workout: return "workout_duration"
        }
    }

    var unit: String {
        switch self {
        case .steps: return "count"
        case .activeEnergy: return "kcal"
        case .heartRate, .restingHeartRate: return "bpm"
        case .hrvSDNN: return "ms"
        case .respiratoryRate: return "breaths/min"
        case .oxygenSaturation, .bodyFat: return "percent"
        case .vo2Max: return "ml/kg/min"
        case .bodyTemperature, .basalBodyTemperature: return "celsius"
        case .weight: return "kg"
        case .sleepCore, .sleepDeep, .sleepREM, .sleepAwake, .workout: return "min"
        }
    }

    var statistic: String {
        switch self {
        case .steps, .activeEnergy: return "sum"
        case .sleepCore, .sleepDeep, .sleepREM, .sleepAwake, .workout: return "duration"
        case .restingHeartRate, .hrvSDNN, .respiratoryRate: return "average"
        default: return "sample"
        }
    }

    var physiologicalContext: String {
        switch self {
        case .sleepDeep: return "deep_sleep"
        case .sleepCore, .sleepREM, .sleepAwake: return "sleep"
        case .restingHeartRate: return "rest"
        case .workout: return "workout"
        case .steps, .activeEnergy: return "mixed"
        default: return "unknown"
        }
    }

    var measurementProtocol: String {
        switch self {
        case .hrvSDNN: return "apple_sdnn_window"
        case .sleepCore, .sleepDeep, .sleepREM, .sleepAwake: return "apple_sleep_stage"
        case .workout: return "apple_workout_duration"
        case .bodyTemperature: return "apple_body_temperature_sample"
        case .basalBodyTemperature: return "apple_basal_body_temperature_sample"
        default: return "apple_health_sample"
        }
    }
}

nonisolated enum AppleHealthObservationMapper {
    static func map(_ record: AppleHealthSampleRecord, syncedAt: Date) -> HealthObservationInput? {
        let duration = record.endDate.timeIntervalSince(record.startDate)
        guard duration >= 0 else { return nil }
        if record.kind == .hrvSDNN && duration <= 0 { return nil }
        if isDuration(record.kind) && duration <= 0 { return nil }

        let timeZone = record.timeZoneIdentifier.flatMap(TimeZone.init(identifier:))
        let fallback = TimeZone.current
        let startOffset = (timeZone ?? fallback).secondsFromGMT(for: record.startDate) / 60
        let endOffset = (timeZone ?? fallback).secondsFromGMT(for: record.endDate) / 60
        let startMilliseconds = milliseconds(record.startDate)
        let endMilliseconds = milliseconds(record.endDate)
        let civilDate = civilDate(for: record.startDate, offsetMinutes: startOffset)
        var flags: [String] = []
        if startOffset != endOffset { flags.append("timezone_transition") }
        if record.wasUserEntered { flags.append("manual_entry") }

        let interval = duration > 0
        let rawValue = normalizedValue(record)
        guard rawValue.isFinite else { return nil }
        let isPlausible = plausibleRange(for: record.kind).contains(rawValue)
        if !isPlausible { flags.append("outlier") }

        return HealthObservationInput(
            provider: "apple_health",
            sourceFamily: "apple_health",
            sourceOriginId: record.sourceBundleIdentifier,
            sourceApp: record.sourceName,
            deviceModel: record.deviceModel,
            recordingMethod: record.wasUserEntered ? "manual" : (record.kind == .workout ? "active" : "passive"),
            providerField: record.providerFieldOverride ?? record.kind.providerField,
            measurementProtocol: record.kind.measurementProtocol,
            measurementWindowSeconds: interval && duration <= 7 * 24 * 60 * 60
                ? max(1, Int(duration.rounded()))
                : nil,
            physiologicalContext: record.kind.physiologicalContext,
            providerAlgorithmVersion: record.sourceVersion,
            externalId: record.id.uuidString.lowercased(),
            revision: 0,
            metric: record.kind.metric,
            statistic: record.kind.statistic,
            value: isPlausible ? rawValue : nil,
            unit: record.kind.unit,
            granularity: interval ? "interval" : "sample",
            physicalStartAt: startMilliseconds,
            physicalEndAt: endMilliseconds,
            timeZoneStartId: timeZone?.identifier,
            timeZoneEndId: timeZone?.identifier,
            localOffsetStartMinutes: startOffset,
            localOffsetEndMinutes: endOffset,
            civilDate: civilDate,
            capturedAt: endMilliseconds,
            syncedAt: milliseconds(syncedAt),
            sampleCount: 1,
            expectedSampleCount: nil,
            missingReason: isPlausible ? nil : "invalid",
            deleted: false,
            qualityFlags: flags,
            providerMetadata: [:]
        )
    }

    private static func normalizedValue(_ record: AppleHealthSampleRecord) -> Double {
        switch record.kind {
        case .oxygenSaturation, .bodyFat:
            return record.value * 100
        case .sleepCore, .sleepDeep, .sleepREM, .sleepAwake, .workout:
            return record.endDate.timeIntervalSince(record.startDate) / 60
        default:
            return record.value
        }
    }

    private static func isDuration(_ kind: AppleHealthSampleKind) -> Bool {
        switch kind {
        case .sleepCore, .sleepDeep, .sleepREM, .sleepAwake, .workout: return true
        default: return false
        }
    }

    private static func plausibleRange(for kind: AppleHealthSampleKind) -> ClosedRange<Double> {
        switch kind {
        case .steps: return 0...200_000
        case .activeEnergy: return 0...20_000
        case .heartRate: return 20...260
        case .restingHeartRate: return 20...220
        case .hrvSDNN: return 0...1_000
        case .respiratoryRate: return 2...80
        case .oxygenSaturation, .bodyFat: return 0...100
        case .vo2Max: return 1...100
        case .bodyTemperature, .basalBodyTemperature: return 25...45
        case .weight: return 1...500
        case .sleepCore, .sleepDeep, .sleepREM, .sleepAwake, .workout: return 0...1_500
        }
    }

    private static func milliseconds(_ date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1_000).rounded())
    }

    private static func civilDate(for date: Date, offsetMinutes: Int) -> String {
        let shifted = date.addingTimeInterval(TimeInterval(offsetMinutes * 60))
        let components = Calendar(identifier: .gregorian).dateComponents(in: TimeZone(secondsFromGMT: 0)!, from: shifted)
        return String(format: "%04d-%02d-%02d", components.year ?? 0, components.month ?? 0, components.day ?? 0)
    }
}

/// Lossless scalar metadata accepted by the health-observation contract. It is
/// deliberately not interpreted on-device: unknown provider enum values remain
/// attributable facts rather than becoming invented semantics.
nonisolated enum HealthObservationMetadataValue: Codable, Equatable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null }
        else if let value = try? container.decode(Bool.self) { self = .bool(value) }
        else if let value = try? container.decode(Double.self) { self = .number(value) }
        else { self = .string(try container.decode(String.self)) }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }
}
