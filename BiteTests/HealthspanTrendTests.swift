import Foundation
import Testing
@testable import Bite

struct HealthspanTrendTests {
    @Test func eligibilityDTOKeepsProvenanceFreshnessAndHonestNullScores() throws {
        let result = try Self.decode(Self.payload)
        #expect(result.model.id == "healthspan-trend-v1")
        #expect(result.healthspanTrend.compositeScore == nil)
        #expect(result.healthspanTrend.biologicalAge == nil)
        #expect(result.healthspanTrend.paceOfAging == nil)
        let sleep = try #require(result.domains.first)
        #expect(sleep.basis?.provider == "apple_health")
        #expect(sleep.basis?.deviceModel == "Watch9,4")
        #expect(sleep.trend?.directionIsNotClinicalInterpretation == true)
        #expect(sleep.dataQualityMeaning == "data_quality_score_not_clinical_confidence")
    }

    @MainActor
    @Test func modelExposesLoadedEligibilityWithoutDerivingAScore() async throws {
        let expected = try Self.decode(Self.payload)
        let model = HealthspanTrendModel(client: .init(fetchEligibility: { expected }))
        await model.load()
        #expect(model.phase == .loaded(expected))
    }

    @MainActor
    @Test func modelDistinguishesTransportFailureFromInsufficientData() async {
        let model = HealthspanTrendModel(client: .init(fetchEligibility: { throw TestFailure.offline }))
        await model.load()
        guard case .unavailable(let message) = model.phase else {
            Issue.record("Expected an unavailable state")
            return
        }
        #expect(message.contains("couldn’t be refreshed"))
    }

    private enum TestFailure: Error { case offline }

    private static func decode(_ data: Data) throws -> HealthspanTrendEligibilityDTO {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(HealthspanTrendEligibilityDTO.self, from: data)
    }

    private static let payload = Data(#"""
    {
      "model":{"id":"healthspan-trend-v1","version":1},
      "asOf":1000,"asOfCivilDate":"2026-07-11","inputDigest":"digest",
      "evidence":{"dailyFactCount":42,"firstCivilDate":"2026-05-16","lastCivilDate":"2026-07-10"},
      "healthspanTrend":{"kind":"domain_only","compositeScore":null,"biologicalAge":null,"paceOfAging":null,"reason":"no_validated_composite_or_aging_model"},
      "domains":[{
        "domain":"sleep","state":"established","sourceSelectionRequired":false,"basisSeries":"sleep-series",
        "staleWarning":false,"staleSuppressed":false,"dataQualityScore":0.82,"dataQualityMeaning":"data_quality_score_not_clinical_confidence",
        "trend":{"baselineMedian":7.1,"currentMedian":7.4,"medianChange":0.3,"comparisonTransform":"identity","standardizedChange":0.2,"directionIsNotClinicalInterpretation":true},
        "exclusions":{"unresolvedDays":0,"explicitMissingDays":1,"qualityFlaggedObservations":2,"reasons":[]},
        "sourceMix":["apple_health|watch|protocol|Watch9,4|algorithm"],
        "series":[{
          "seriesKey":"sleep-series","sourceKey":"apple_health|watch|protocol|Watch9,4|algorithm","metric":"sleep_core","unit":"hours",
          "provider":"apple_health","deviceModel":"Watch9,4","state":"established","daysWithData":42,"freshnessHours":4,
          "staleWarning":false,"staleSuppressed":false,"dataQualityScore":0.82,
          "trend":{"baselineMedian":7.1,"currentMedian":7.4,"medianChange":0.3,"comparisonTransform":"identity","standardizedChange":0.2,"directionIsNotClinicalInterpretation":true}
        }]
      }]
    }
    """#.utf8)
}
