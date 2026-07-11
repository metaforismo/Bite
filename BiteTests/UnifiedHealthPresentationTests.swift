import Foundation
import Testing
@testable import Bite

@Suite("Unified health presentation")
struct UnifiedHealthPresentationTests {
    @Test("Decodes server-selected source, conflict, and unknown provider safely")
    func decodesContract() throws {
        let data = Data(#"""
        {
          "schemaVersion":1,
          "generatedAt":1720000000000,
          "window":{"startAt":1719913600000,"endAt":1720000000000,"civilTimeZoneId":"Europe/Rome"},
          "metrics":[
            {"metric":"steps","statistic":"sum","value":8200,"unit":"count","capturedAt":1720000000000,"civilDate":"2026-07-11","freshness":"fresh","confidence":"high","status":"available","missingReason":null,"selectedSource":{"provider":"google_health","sourceFamily":"fitbit","sourceApp":"Fitbit","deviceModel":"Fitbit Air","recordingMethod":"automatic"},"candidates":[]},
            {"metric":"sleep_core","statistic":"sum","value":null,"unit":"min","capturedAt":null,"civilDate":"2026-07-11","freshness":"unknown","confidence":"insufficient","status":"conflict","missingReason":"source_conflict","selectedSource":null,"candidates":[{"provider":"future_provider","sourceFamily":"future","sourceApp":null,"deviceModel":null,"recordingMethod":null,"value":420,"unit":"min","capturedAt":null,"civilDate":"2026-07-11"}]}
          ],
          "conflicts":[{"metric":"sleep_core","statistic":"sum","reason":"cross_provider_disagreement","providers":["apple_health","google_health"]}],
          "sourcePreference":{"mode":"automatic","providers":["apple_health","google_health"]}
        }
        """#.utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let result = try decoder.decode(UnifiedHealthPresentationDTO.self, from: data)

        #expect(result.schemaVersion == 1)
        #expect(result.metrics[0].selectedSource?.provider == .googleHealth)
        #expect(result.metrics[0].selectedSource?.displayName == "Fitbit Air")
        #expect(result.metrics[1].isConflict)
        #expect(result.metrics[1].candidates[0].provider == .unknown("future_provider"))
        #expect(result.metrics[0].hasResolvedSourceDisagreement == false)
    }

    @Test("Available preferred-source metric retains disagreement warning")
    func availableMetricRetainsConflictWarning() throws {
        let data = Data(#"""
        {"metric":"steps","statistic":"sum","value":8200,"unit":"count","capturedAt":1720000000000,"civilDate":"2026-07-11","freshness":"fresh","confidence":"low","status":"available","missingReason":"cross_provider_disagreement","selectedSource":{"provider":"google_health","sourceFamily":"fitbit","sourceApp":"Fitbit","deviceModel":"Fitbit Air","recordingMethod":"automatic"},"candidates":[]}
        """#.utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let metric = try decoder.decode(UnifiedHealthMetricDTO.self, from: data)
        #expect(metric.isAvailable)
        #expect(metric.hasResolvedSourceDisagreement)
    }

    @Test("Decodes protocol, context, quality, and unknown provider metadata losslessly")
    func decodesPhysiologyMetadata() throws {
        let data = Data(#"""
        {"metric":"skin_temperature_delta","statistic":"average","value":0.4,"unit":"celsius_delta","capturedAt":1720000000000,"civilDate":"2026-07-11","freshness":"fresh","confidence":"high","status":"available","missingReason":null,"selectedSource":{"provider":"google_health","sourceFamily":"fitbit","sourceApp":"Fitbit","deviceModel":"Fitbit Air","recordingMethod":"automatic","measurementProtocol":"google_nightly_skin_temperature_minus_30d_median_baseline","physiologicalContext":"sleep","providerAlgorithmVersion":null,"providerMetadata":{"futureEnum":"FUTURE_VALUE","signalToNoise":2.5,"estimated":true,"optional":null},"qualityFlags":["provider_estimated"]},"candidates":[]}
        """#.utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let metric = try decoder.decode(UnifiedHealthMetricDTO.self, from: data)
        let source = try #require(metric.selectedSource)
        #expect(source.measurementProtocol == "google_nightly_skin_temperature_minus_30d_median_baseline")
        #expect(source.physiologicalContext == "sleep")
        #expect(source.qualityFlags == ["provider_estimated"])
        #expect(source.providerMetadata?["futureEnum"] == .string("FUTURE_VALUE"))
        #expect(source.providerMetadata?["signalToNoise"] == .number(2.5))
        #expect(source.providerMetadata?["estimated"] == .bool(true))
        #expect(source.providerMetadata?["optional"] == .null)
    }

    @Test("Today and Biology physiology ordering is deterministic")
    func physiologyOrdering() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        func metric(_ name: String) throws -> UnifiedHealthMetricDTO {
            try decoder.decode(UnifiedHealthMetricDTO.self, from: Data(#"{"metric":"\#(name)","statistic":"average","value":1,"unit":"","capturedAt":null,"civilDate":null,"freshness":"fresh","confidence":"high","status":"available","missingReason":null,"selectedSource":null,"candidates":[]}"#.utf8))
        }
        let input = try [metric("vo2_max"), metric("basal_body_temperature"), metric("unknown_future_signal"), metric("spo2"), metric("body_temperature"), metric("core_body_temperature"), metric("resting_heart_rate")]
        #expect(UnifiedHealthMetricOrdering.todayVitals.apply(to: input).map(\.metric) == ["resting_heart_rate", "spo2", "body_temperature", "basal_body_temperature", "core_body_temperature", "vo2_max", "unknown_future_signal"])
        #expect(UnifiedHealthMetricOrdering.physiology.apply(to: input).map(\.metric) == ["spo2", "resting_heart_rate", "body_temperature", "basal_body_temperature", "core_body_temperature", "vo2_max", "unknown_future_signal"])
        #expect(UnifiedHealthMetricOrdering.server.apply(to: input).map(\.metric) == input.map(\.metric))
    }

    @Test("Presentation model never converts transport failure into health data")
    @MainActor
    func modelFailureIsUnavailable() async {
        let model = UnifiedHealthPresentationModel(client: .init(
            fetchPresentation: { throw TestFailure.offline },
            fetchPairedDevices: { throw TestFailure.offline }
        ))
        await model.load()
        guard case .unavailable = model.phase else {
            Issue.record("Expected unavailable state")
            return
        }
        #expect(model.presentation == nil)
    }

    @Test("Refresh failure preserves the last authoritative presentation")
    @MainActor
    func refreshFailurePreservesLoadedPresentation() async throws {
        let expected = try Self.presentation()
        let source = SequencedPresentation(first: expected)
        let model = UnifiedHealthPresentationModel(client: .init(
            fetchPresentation: { try await source.next() },
            fetchPairedDevices: { throw TestFailure.offline }
        ))

        await model.load()
        await model.load()

        #expect(model.presentation == expected)
    }

    @Test("Presentation cache reuses a fresh response deterministically")
    func presentationCacheHitAvoidsDuplicateFetch() async throws {
        let expected = try Self.presentation()
        let counter = FetchCounter(value: expected)
        let cache = UnifiedHealthPresentationCache(maxAge: 30)

        let first = try await cache.value { try await counter.fetch() }
        let second = try await cache.value { try await counter.fetch() }

        #expect(first == expected)
        #expect(second == expected)
        #expect(await counter.count == 1)
    }

    @Test("Presentation cache coalesces simultaneous misses")
    func presentationCacheCoalescesConcurrentFetches() async throws {
        let expected = try Self.presentation()
        let counter = FetchCounter(value: expected, yields: 10)
        let cache = UnifiedHealthPresentationCache(maxAge: 30)

        async let first = cache.value { try await counter.fetch() }
        async let second = cache.value { try await counter.fetch() }
        let values = try await [first, second]

        #expect(values == [expected, expected])
        #expect(await counter.count == 1)
    }

    @Test("Forced refresh bypasses a fresh presentation cache entry")
    func presentationCacheForceRefreshes() async throws {
        let expected = try Self.presentation()
        let counter = FetchCounter(value: expected)
        let cache = UnifiedHealthPresentationCache(maxAge: 30)

        _ = try await cache.value { try await counter.fetch() }
        _ = try await cache.value(forceRefresh: true) { try await counter.fetch() }

        #expect(await counter.count == 2)
    }

    @Test("Presentation cache never crosses authenticated accounts")
    func presentationCacheIsIsolatedByAccount() async throws {
        let expected = try Self.presentation()
        let counter = FetchCounter(value: expected)
        let cache = UnifiedHealthPresentationCache(maxAge: 30)

        _ = try await cache.value(for: "account-a") { try await counter.fetch() }
        _ = try await cache.value(for: "account-b") { try await counter.fetch() }
        _ = try await cache.value(for: "account-a") { try await counter.fetch() }

        await cache.invalidate(cacheKey: "account-a")
        _ = try await cache.value(for: "account-a") { try await counter.fetch() }
        _ = try await cache.value(for: "account-b") { try await counter.fetch() }

        #expect(await counter.count == 3)
    }

    @Test("Presentation cache expires exactly at its TTL boundary")
    func presentationCacheTTLBoundaryUsesInjectedClock() async throws {
        let expected = try Self.presentation()
        let counter = FetchCounter(value: expected)
        let clock = TestClock(Date(timeIntervalSince1970: 1_000))
        let cache = UnifiedHealthPresentationCache(maxAge: 30, now: { clock.now })

        _ = try await cache.value { try await counter.fetch() }
        clock.advance(by: 29.999)
        _ = try await cache.value { try await counter.fetch() }
        #expect(await counter.count == 1)

        clock.advance(by: 0.001)
        _ = try await cache.value { try await counter.fetch() }
        #expect(await counter.count == 2)
    }

    @Test("Failed presentation fetch is never cached")
    func presentationCacheRetriesAfterFailure() async throws {
        let expected = try Self.presentation()
        let counter = FailOnceFetchCounter(value: expected)
        let cache = UnifiedHealthPresentationCache(maxAge: 30)

        await #expect(throws: TestFailure.self) {
            _ = try await cache.value { try await counter.fetch() }
        }
        let recovered = try await cache.value { try await counter.fetch() }

        #expect(recovered == expected)
        #expect(await counter.count == 2)
    }

    @Test("Cancelled device refresh restores a stable phase")
    @MainActor
    func cancelledDeviceRefreshDoesNotStickLoading() async {
        let status = GoogleHealthConnectionDTO(
            status: .connected,
            connectedAt: nil,
            lastSyncAt: nil,
            grantedScopes: [],
            missingScopes: [],
            errorCode: nil
        )
        let model = GoogleHealthConnectionModel(
            client: .init(
                fetchStatus: { status },
                createAuthorizationSession: { throw TestFailure.offline },
                disconnect: { _ in throw TestFailure.offline },
                fetchPairedDevices: { throw CancellationError() }
            ),
            authorizer: CancellingAuthorizer()
        )

        await model.load()
        guard case .idle = model.devicesPhase else {
            Issue.record("Cancelled device load must restore idle")
            return
        }
    }

    @Test("Decodes stale paired inventory without exposing hardware identifiers")
    func decodesDevices() throws {
        let data = Data(#"""
        {"schemaVersion":1,"status":"stale","fetchedAt":1720000000000,"expiresAt":1720000300000,"devices":[{"id":"opaque-server-hash","productName":"Fitbit Air","deviceType":"tracker","batteryPercent":63,"lastSyncAt":1720000000000,"features":["heart_rate","future_signal"]}]}
        """#.utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let result = try decoder.decode(PairedHealthDevicesDTO.self, from: data)
        #expect(result.status == "stale")
        #expect(result.devices.first?.id == "opaque-server-hash")
        #expect(result.devices.first?.features.contains("future_signal") == true)
    }

    private static func presentation() throws -> UnifiedHealthPresentationDTO {
        let data = Data(#"""
        {"schemaVersion":1,"generatedAt":1720000000000,"window":{"startAt":1719913600000,"endAt":1720000000000,"civilTimeZoneId":"Europe/Rome"},"metrics":[],"conflicts":[],"sourcePreference":{"mode":"automatic","providers":["apple_health"]}}
        """#.utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(UnifiedHealthPresentationDTO.self, from: data)
    }
}

private enum TestFailure: Error { case offline }

private actor SequencedPresentation {
    private let first: UnifiedHealthPresentationDTO
    private var returned = false

    init(first: UnifiedHealthPresentationDTO) { self.first = first }

    func next() throws -> UnifiedHealthPresentationDTO {
        if returned { throw TestFailure.offline }
        returned = true
        return first
    }
}

private actor FetchCounter {
    private(set) var count = 0
    private let value: UnifiedHealthPresentationDTO
    private let yields: Int

    init(value: UnifiedHealthPresentationDTO, yields: Int = 0) {
        self.value = value
        self.yields = yields
    }

    func fetch() async throws -> UnifiedHealthPresentationDTO {
        count += 1
        for _ in 0..<yields { await Task.yield() }
        return value
    }
}

private actor FailOnceFetchCounter {
    private(set) var count = 0
    private let value: UnifiedHealthPresentationDTO

    init(value: UnifiedHealthPresentationDTO) { self.value = value }

    func fetch() throws -> UnifiedHealthPresentationDTO {
        count += 1
        if count == 1 { throw TestFailure.offline }
        return value
    }
}

private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Date

    init(_ value: Date) { self.value = value }

    var now: Date { lock.withLock { value } }

    func advance(by interval: TimeInterval) {
        lock.withLock { value = value.addingTimeInterval(interval) }
    }
}

@MainActor
private final class CancellingAuthorizer: GoogleHealthAuthorizing {
    func authorize(at url: URL, expectedAttemptID: String, expiresAt: Date) async throws -> GoogleHealthAuthorizationOutcome {
        throw CancellationError()
    }

    func handleOpenURL(_ url: URL) -> Bool { false }
    func cancel() {}
}
