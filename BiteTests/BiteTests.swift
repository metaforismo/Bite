//
//  BiteTests.swift
//  BiteTests
//
//  Created by Francesco Giannicola on 03/03/26.
//

import Foundation
import Testing
@testable import Bite

struct BiteTests {

    @Test func legacyProfileWithoutDateOfBirthStillDecodes() throws {
        var profile = UserProfile.default
        profile.name = "Legacy"
        profile.dateOfBirth = Date(timeIntervalSince1970: 0)
        let encoded = try JSONEncoder().encode(profile)
        var object = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        object.removeValue(forKey: "dateOfBirth")
        let legacyData = try JSONSerialization.data(withJSONObject: object)

        let decoded = try JSONDecoder().decode(UserProfile.self, from: legacyData)
        #expect(decoded.name == "Legacy")
        #expect(decoded.dateOfBirth == nil)
    }

    @MainActor
    @Test func swiftDataProfilePersistsAndUpdatesDateOfBirth() {
        let first = Date(timeIntervalSince1970: 315_532_800)
        var profile = UserProfile.default
        profile.dateOfBirth = first
        let stored = SDUserProfile(profile: profile)
        #expect(stored.toStruct().dateOfBirth == first)

        let corrected = Date(timeIntervalSince1970: 347_155_200)
        profile.dateOfBirth = corrected
        stored.update(from: profile)
        #expect(stored.toStruct().dateOfBirth == corrected)
    }

    @MainActor
    @Test func phenotypicSnapshotKeepsSpecimenProvenance() {
        let specimen = Date(timeIntervalSince1970: 1_750_000_000)
        let snapshot = BiologicalAgeSnapshot(
            chronologicalAge: 42,
            biologicalAge: 34.7,
            confidence: 1,
            breakdown: .empty,
            modelId: "levine-clinical-phenoage",
            modelVersion: 1,
            sourceLabReportId: "lab-1",
            sourceTakenAt: specimen,
            inputDigest: "abc123"
        )
        #expect(snapshot.sourceLabReportId == "lab-1")
        #expect(snapshot.sourceTakenAt == specimen)
        #expect(snapshot.modelVersion == 1)
        #expect(snapshot.inputDigest == "abc123")
    }

    @MainActor
    @Test func birthDateSyncUsesCalendarDateNotTimestamp() {
        let date = Calendar.current.date(from: DateComponents(year: 1984, month: 7, day: 11))!
        #expect(RemoteAIService.calendarDateString(date) == "1984-07-11")
    }

    @MainActor
    @Test func profileNutritionExportDeclaresItsNarrowScope() throws {
        let data = try StorageService.shared.exportProfileAndNutritionData()
        let payload = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(payload["format"] as? String == "bite-profile-nutrition-v1")
        #expect(payload["included"] as? [String] == [
            "profile", "food_logs", "saved_foods", "weight_entries",
        ])
        #expect(payload["profile"] != nil)
        #expect(payload["logs"] != nil)
        #expect(payload["savedEntries"] != nil)
        #expect(payload["weightEntries"] != nil)
    }

}
