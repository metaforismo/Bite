import Foundation

nonisolated enum UnifiedHealthProvider: Equatable, Sendable {
    case appleHealth
    case googleHealth
    case unknown(String)
}

extension UnifiedHealthProvider: Decodable {
    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        switch raw {
        case "apple_health": self = .appleHealth
        case "google_health": self = .googleHealth
        default: self = .unknown(raw)
        }
    }
}

nonisolated struct UnifiedHealthSourceDTO: Decodable, Equatable, Sendable {
    let provider: UnifiedHealthProvider
    let sourceFamily: String
    let sourceApp: String?
    let deviceModel: String?
    let recordingMethod: String?
    let measurementProtocol: String?
    let physiologicalContext: String?
    let providerAlgorithmVersion: String?
    let providerMetadata: [String: HealthObservationMetadataValue]?
    let qualityFlags: [String]?

    var displayName: String {
        if let deviceModel, !deviceModel.isEmpty { return deviceModel }
        if let sourceApp, !sourceApp.isEmpty { return sourceApp }
        switch provider {
        case .appleHealth: return "Apple Health"
        case .googleHealth: return "Google Health"
        case .unknown: return "Health source"
        }
    }
}

nonisolated struct UnifiedHealthCandidateDTO: Decodable, Equatable, Sendable {
    let provider: UnifiedHealthProvider
    let sourceFamily: String
    let sourceApp: String?
    let deviceModel: String?
    let recordingMethod: String?
    let measurementProtocol: String?
    let physiologicalContext: String?
    let providerAlgorithmVersion: String?
    let providerMetadata: [String: HealthObservationMetadataValue]?
    let qualityFlags: [String]?
    let value: Double?
    let unit: String
    let capturedAt: Int64?
    let civilDate: String?
}

nonisolated struct UnifiedHealthMetricDTO: Decodable, Equatable, Identifiable, Sendable {
    let metric: String
    let statistic: String
    let value: Double?
    let unit: String
    let capturedAt: Int64?
    let civilDate: String?
    let freshness: String
    let confidence: String
    let status: String
    let missingReason: String?
    let selectedSource: UnifiedHealthSourceDTO?
    let candidates: [UnifiedHealthCandidateDTO]

    var id: String { "\(metric):\(statistic)" }
    var isAvailable: Bool { status == "available" && value != nil }
    var isConflict: Bool { status == "conflict" }
    var hasResolvedSourceDisagreement: Bool {
        isAvailable && missingReason == "cross_provider_disagreement"
    }

    var valueText: String {
        guard value != nil else { return "—" }
        let formatted = numberText
        return unit.isEmpty ? formatted : "\(formatted) \(unit)"
    }

    var numberText: String {
        guard let value else { return "—" }
        return value.rounded() == value
            ? value.formatted(.number.precision(.fractionLength(0)))
            : value.formatted(.number.precision(.fractionLength(1)))
    }
}

nonisolated enum UnifiedHealthMetricOrdering: Sendable {
    case server
    case todayVitals
    case physiology

    func apply(to metrics: [UnifiedHealthMetricDTO]) -> [UnifiedHealthMetricDTO] {
        guard self != .server else { return metrics }
        let priority: [String]
        switch self {
        case .server: priority = []
        case .todayVitals:
            priority = ["resting_heart_rate", "hrv_rmssd", "hrv_sdnn", "respiratory_rate", "spo2", "skin_temperature_delta", "body_temperature", "basal_body_temperature", "core_body_temperature", "vo2_max"]
        case .physiology:
            priority = ["spo2", "respiratory_rate", "resting_heart_rate", "hrv_rmssd", "hrv_sdnn", "skin_temperature_delta", "body_temperature", "basal_body_temperature", "core_body_temperature", "vo2_max"]
        }
        let rank = Dictionary(uniqueKeysWithValues: priority.enumerated().map { ($1, $0) })
        return metrics.sorted {
            let lhs = rank[$0.metric] ?? Int.max
            let rhs = rank[$1.metric] ?? Int.max
            return lhs == rhs ? $0.id < $1.id : lhs < rhs
        }
    }
}

nonisolated struct UnifiedHealthPresentationDTO: Decodable, Equatable, Sendable {
    struct Window: Decodable, Equatable, Sendable {
        let startAt: Int64
        let endAt: Int64
        let civilTimeZoneId: String
    }
    struct Conflict: Decodable, Equatable, Sendable {
        let metric: String
        let statistic: String
        let reason: String
        let providers: [String]
    }
    struct SourcePreference: Decodable, Equatable, Sendable {
        let mode: String
        let providers: [UnifiedHealthProvider]
    }

    let schemaVersion: Int
    let generatedAt: Int64
    let window: Window
    let metrics: [UnifiedHealthMetricDTO]
    let conflicts: [Conflict]
    let sourcePreference: SourcePreference
}

nonisolated struct PairedHealthDevicesDTO: Decodable, Equatable, Sendable {
    struct Device: Decodable, Equatable, Identifiable, Sendable {
        let id: String
        let productName: String?
        let deviceType: String
        let batteryPercent: Double?
        let lastSyncAt: Int64?
        let features: [String]

        var lastSyncDate: Date? {
            lastSyncAt.map { Date(timeIntervalSince1970: TimeInterval($0) / 1_000) }
        }
    }

    let schemaVersion: Int
    let status: String
    let fetchedAt: Int64?
    let expiresAt: Int64?
    let devices: [Device]
}

nonisolated struct UnifiedHealthPresentationClient: Sendable {
    private var presentation: @Sendable (_ forceRefresh: Bool) async throws -> UnifiedHealthPresentationDTO
    var fetchPairedDevices: @Sendable () async throws -> PairedHealthDevicesDTO

    init(
        fetchPresentation: @escaping @Sendable () async throws -> UnifiedHealthPresentationDTO,
        fetchPairedDevices: @escaping @Sendable () async throws -> PairedHealthDevicesDTO
    ) {
        self.presentation = { _ in try await fetchPresentation() }
        self.fetchPairedDevices = fetchPairedDevices
    }

    private init(
        presentation: @escaping @Sendable (_ forceRefresh: Bool) async throws -> UnifiedHealthPresentationDTO,
        fetchPairedDevices: @escaping @Sendable () async throws -> PairedHealthDevicesDTO
    ) {
        self.presentation = presentation
        self.fetchPairedDevices = fetchPairedDevices
    }

    func fetchPresentation(forceRefresh: Bool = false) async throws -> UnifiedHealthPresentationDTO {
        try await presentation(forceRefresh)
    }

    @MainActor
    static func live(api: BiteAPIClient) -> Self {
        let cacheKey = AuthService.shared.session?.uid ?? "signed-out"
        return Self(
            presentation: { forceRefresh in
                try await UnifiedHealthPresentationCache.shared.value(for: cacheKey, forceRefresh: forceRefresh) {
                    try await api.get("/v1/health/presentation")
                }
            },
            fetchPairedDevices: { try await api.get("/v1/integrations/google-health/devices") }
        )
    }
}

/// Process-wide cache for the source-attributed health presentation shared by
/// Today, Biology, and Coach. The actor coalesces simultaneous misses so tab
/// construction cannot fan out identical authenticated requests.
actor UnifiedHealthPresentationCache {
    static let shared = UnifiedHealthPresentationCache()

    private struct Entry {
        let value: UnifiedHealthPresentationDTO
        let storedAt: Date
    }

    private let maxAge: TimeInterval
    private let now: @Sendable () -> Date
    private var entries: [String: Entry] = [:]
    private var inFlight: [String: Task<UnifiedHealthPresentationDTO, Error>] = [:]

    init(maxAge: TimeInterval = 30, now: @escaping @Sendable () -> Date = Date.init) {
        self.maxAge = maxAge
        self.now = now
    }

    func value(
        for cacheKey: String = "test",
        forceRefresh: Bool = false,
        fetch: @escaping @Sendable () async throws -> UnifiedHealthPresentationDTO
    ) async throws -> UnifiedHealthPresentationDTO {
        if !forceRefresh,
           let entry = entries[cacheKey],
           now().timeIntervalSince(entry.storedAt) < maxAge {
            return entry.value
        }
        if let inFlight = inFlight[cacheKey] { return try await inFlight.value }

        let task = Task { try await fetch() }
        inFlight[cacheKey] = task
        do {
            let value = try await task.value
            entries[cacheKey] = Entry(value: value, storedAt: now())
            inFlight[cacheKey] = nil
            return value
        } catch {
            inFlight[cacheKey] = nil
            throw error
        }
    }

    func invalidate(cacheKey: String) {
        entries[cacheKey] = nil
    }
}
