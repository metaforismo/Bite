import Foundation
import Testing
@testable import Bite

struct AppleHealthObservationTests {
    @MainActor
    @Test func dataEraseBarrierInvalidatesActiveGenerationAndBlocksRestart() throws {
        let barrier = AppleHealthSyncGenerationBarrier()
        let active = try barrier.start()
        try barrier.validate(active)

        barrier.beginDataErase()
        #expect(throws: CancellationError.self) { try barrier.validate(active) }
        #expect(throws: CancellationError.self) { _ = try barrier.start() }

        barrier.endDataErase()
        let next = try barrier.start()
        #expect(next > active)
        try barrier.validate(next)
    }

    @Test func hrvPreservesAppleSDNNProtocolAndSourceLineage() throws {
        let record = sample(
            kind: .hrvSDNN,
            value: 47.5,
            start: Self.date("2026-07-09T22:10:00Z"),
            end: Self.date("2026-07-09T22:11:00Z"),
            timeZone: "Europe/Rome"
        )
        let observation = try #require(AppleHealthObservationMapper.map(record, syncedAt: Self.date("2026-07-10T07:00:00Z")))

        #expect(observation.provider == "apple_health")
        #expect(observation.sourceOriginId == "com.apple.health")
        #expect(observation.sourceApp == "Apple Health")
        #expect(observation.deviceModel == "Watch7,1")
        #expect(observation.providerAlgorithmVersion == "11.0")
        #expect(observation.metric == "hrv_sdnn")
        #expect(observation.measurementProtocol == "apple_sdnn_window")
        #expect(observation.measurementWindowSeconds == 60)
        #expect(observation.unit == "ms")
        #expect(observation.value == 47.5)
        #expect(observation.localOffsetStartMinutes == 120)
        #expect(observation.civilDate == "2026-07-10")
    }

    @Test func mapperPreservesTrueZeroInsteadOfEncodingMissing() throws {
        let observation = try #require(AppleHealthObservationMapper.map(
            sample(kind: .steps, value: 0),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))

        #expect(observation.value == 0)
        #expect(observation.missingReason == nil)
        #expect(observation.deleted == false)
    }

    @Test func oxygenFractionIsConvertedToCanonicalPercent() throws {
        let observation = try #require(AppleHealthObservationMapper.map(
            sample(kind: .oxygenSaturation, value: 0.975),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        #expect(observation.metric == "spo2")
        #expect(observation.unit == "percent")
        #expect(observation.value == 97.5)
    }

    @Test func appleBodyTemperatureRemainsAbsoluteCelsius() throws {
        let observation = try #require(AppleHealthObservationMapper.map(
            sample(kind: .bodyTemperature, value: 36.7),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        #expect(observation.metric == "body_temperature")
        #expect(observation.unit == "celsius")
        #expect(observation.value == 36.7)
        #expect(observation.measurementProtocol == "apple_body_temperature_sample")
        #expect(observation.providerField == "HKQuantityTypeIdentifierBodyTemperature")
        #expect(observation.physiologicalContext == "unknown")
    }

    @Test func basalTemperatureIsAbsoluteAndDistinctByProtocolAndProviderField() throws {
        let observation = try #require(AppleHealthObservationMapper.map(
            sample(kind: .basalBodyTemperature, value: 36.4),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        #expect(observation.metric == "basal_body_temperature")
        #expect(observation.unit == "celsius")
        #expect(observation.value == 36.4)
        #expect(observation.measurementProtocol == "apple_basal_body_temperature_sample")
        #expect(observation.providerField == "HKQuantityTypeIdentifierBasalBodyTemperature")
        #expect(observation.physiologicalContext == "unknown")
    }

    @Test func implausibleAbsoluteTemperatureIsAnInvalidGap() throws {
        let observation = try #require(AppleHealthObservationMapper.map(
            sample(kind: .bodyTemperature, value: 60),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        #expect(observation.value == nil)
        #expect(observation.missingReason == "invalid")
        #expect(observation.qualityFlags == ["outlier"])
    }

    @Test func sleepUsesMeasuredIntervalAndKeepsStageDistinct() throws {
        let start = Self.date("2026-07-09T23:00:00Z")
        let end = Self.date("2026-07-10T00:30:00Z")
        let observation = try #require(AppleHealthObservationMapper.map(
            sample(kind: .sleepDeep, value: 999, start: start, end: end),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        #expect(observation.metric == "sleep_deep")
        #expect(observation.physiologicalContext == "deep_sleep")
        #expect(observation.statistic == "duration")
        #expect(observation.value == 90)
    }

    @Test func mapperPreservesDSTOffsetsWithoutForcingA24HourDay() throws {
        let observation = try #require(AppleHealthObservationMapper.map(
            sample(
                kind: .sleepREM,
                value: 0,
                start: Self.date("2026-03-28T23:00:00Z"),
                end: Self.date("2026-03-29T07:00:00Z"),
                timeZone: "Europe/Rome"
            ),
            syncedAt: Self.date("2026-03-29T08:00:00Z")
        ))
        #expect(observation.localOffsetStartMinutes == 60)
        #expect(observation.localOffsetEndMinutes == 120)
        #expect(observation.civilDate == "2026-03-29")
        #expect(observation.qualityFlags == ["timezone_transition"])
    }

    @Test func invalidZeroDurationHRVIsNotFabricated() {
        let instant = Self.date("2026-07-10T07:00:00Z")
        #expect(AppleHealthObservationMapper.map(
            sample(kind: .hrvSDNN, value: 50, start: instant, end: instant),
            syncedAt: instant
        ) == nil)
    }

    @Test func implausibleVitalIsPreservedAsInvalidGapNotUploadedAsValue() throws {
        let observation = try #require(AppleHealthObservationMapper.map(
            sample(kind: .heartRate, value: 900),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        #expect(observation.value == nil)
        #expect(observation.missingReason == "invalid")
        #expect(observation.qualityFlags == ["outlier"])
    }

    @Test func deletionIsAnImmutableTombstoneRevision() throws {
        let original = try #require(AppleHealthObservationMapper.map(
            sample(kind: .restingHeartRate, value: 54),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        let deletion = original.deletionRevision()
        #expect(deletion.externalId == original.externalId)
        #expect(deletion.providerField == original.providerField)
        #expect(deletion.revision == 1)
        #expect(deletion.value == nil)
        #expect(deletion.missingReason == "deleted")
        #expect(deletion.deleted)
    }

    @MainActor
    @Test func localDeduplicationUsesServerRevisionIdentity() throws {
        let original = try #require(AppleHealthObservationMapper.map(
            sample(kind: .restingHeartRate, value: 54),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        let deletion = original.deletionRevision()
        let result = AppleHealthSyncService.deduplicated([original, original, deletion, deletion])
        #expect(result == [original, deletion])
    }

    @MainActor
    @Test func identicalReplayReusesExactStoredRevisionAndCorrectionIncrements() throws {
        let firstSync = Self.date("2026-07-10T07:00:00Z")
        let laterSync = Self.date("2026-07-10T08:00:00Z")
        let original = try #require(AppleHealthObservationMapper.map(
            sample(kind: .restingHeartRate, value: 54),
            syncedAt: firstSync
        ))
        let replayCandidate = try #require(AppleHealthObservationMapper.map(
            sample(kind: .restingHeartRate, value: 54),
            syncedAt: laterSync
        ))
        let replay = AppleHealthSyncService.reconciled(candidate: replayCandidate, previous: original)
        #expect(replay == original)

        let correctionCandidate = try #require(AppleHealthObservationMapper.map(
            sample(kind: .restingHeartRate, value: 57),
            syncedAt: laterSync
        ))
        let correction = AppleHealthSyncService.reconciled(candidate: correctionCandidate, previous: original)
        #expect(correction.revision == 1)
        #expect(correction.value == 57)
        #expect(correction.syncedAt == Int64(laterSync.timeIntervalSince1970 * 1_000))

        let deletion = correction.deletionRevision()
        #expect(deletion.revision == 2)
        #expect((deletion.deleted ? deletion : deletion.deletionRevision()) == deletion)
    }

    @MainActor
    @Test func preMetadataLedgerRowsPreserveRevisionLineage() throws {
        let original = try #require(AppleHealthObservationMapper.map(
            sample(kind: .restingHeartRate, value: 54),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        let encoded = try JSONEncoder().encode(original)
        var object = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        object.removeValue(forKey: "providerMetadata")
        let legacy = try JSONSerialization.data(withJSONObject: object)

        let restored = try #require(AppleHealthSyncService.decodeLedgerObservationData(legacy))
        #expect(restored.externalId == original.externalId)
        #expect(restored.revision == original.revision)
        #expect(restored.providerMetadata.isEmpty)
    }

    @Test func anchorOnlyAdvancesForAcceptedOrDuplicateRows() {
        let safe = HealthObservationBatchResponse(
            accepted: 1,
            duplicates: 1,
            conflicts: 0,
            invalid: 0,
            results: [.init(index: 0, status: "accepted"), .init(index: 1, status: "duplicate")]
        )
        let unsafe = HealthObservationBatchResponse(
            accepted: 1,
            duplicates: 0,
            conflicts: 1,
            invalid: 0,
            results: [.init(index: 0, status: "accepted"), .init(index: 1, status: "conflict")]
        )
        #expect(safe.isSafeToAdvanceAnchor)
        #expect(!unsafe.isSafeToAdvanceAnchor)
    }

    @Test func wireEncodingKeepsWorkerStrictCamelCaseContract() throws {
        let observation = try #require(AppleHealthObservationMapper.map(
            sample(kind: .steps, value: 42),
            syncedAt: Self.date("2026-07-10T07:00:00Z")
        ))
        let object = try #require(JSONSerialization.jsonObject(with: JSONEncoder.bite.encode(observation)) as? [String: Any])
        #expect(object["sourceOriginId"] as? String == "com.apple.health")
        #expect(object["physicalStartAt"] != nil)
        #expect(object["source_origin_id"] == nil)
    }

    @Test func permissionGapCopyDoesNotClaimReadDenial() {
        let status = AppleHealthCategoryStatus(
            id: "sleep",
            title: "Sleep stages",
            lastReadableSampleAt: nil,
            freshnessLimitHours: 36
        )
        let detail = status.detail(permission: .requestCompleted)
        #expect(detail.contains("No readable data"))
        #expect(detail.contains("can mean"))
        #expect(!detail.lowercased().contains("denied"))
    }

    private func sample(
        kind: AppleHealthSampleKind,
        value: Double,
        start: Date = AppleHealthObservationTests.date("2026-07-10T06:00:00Z"),
        end: Date = AppleHealthObservationTests.date("2026-07-10T06:05:00Z"),
        timeZone: String? = "UTC"
    ) -> AppleHealthSampleRecord {
        AppleHealthSampleRecord(
            id: UUID(uuidString: "b90edc5f-3607-4285-a6cb-2878f553b60a")!,
            kind: kind,
            startDate: start,
            endDate: end,
            value: value,
            sourceBundleIdentifier: "com.apple.health",
            sourceName: "Apple Health",
            sourceVersion: "11.0",
            deviceModel: "Watch7,1",
            timeZoneIdentifier: timeZone,
            wasUserEntered: false
        )
    }

    private static func date(_ value: String) -> Date {
        ISO8601DateFormatter().date(from: value)!
    }
}
