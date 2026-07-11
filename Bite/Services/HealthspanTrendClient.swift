import Foundation

nonisolated struct HealthspanTrendEligibilityDTO: Decodable, Equatable, Sendable {
    struct Model: Decodable, Equatable, Sendable {
        let id: String
        let version: Int
    }

    struct Evidence: Decodable, Equatable, Sendable {
        let dailyFactCount: Int
        let firstCivilDate: String?
        let lastCivilDate: String?
    }

    struct HealthspanTrend: Decodable, Equatable, Sendable {
        let kind: String
        let compositeScore: Double?
        let biologicalAge: Double?
        let paceOfAging: Double?
        let reason: String
    }

    struct Domain: Decodable, Equatable, Sendable, Identifiable {
        struct Exclusions: Decodable, Equatable, Sendable {
            let unresolvedDays: Int
            let explicitMissingDays: Int
            let qualityFlaggedObservations: Int
            let reasons: [String]
        }

        struct Series: Decodable, Equatable, Sendable {
            struct Trend: Decodable, Equatable, Sendable {
                let baselineMedian: Double
                let currentMedian: Double
                let medianChange: Double
                let comparisonTransform: String
                let standardizedChange: Double?
                let directionIsNotClinicalInterpretation: Bool
            }

            let seriesKey: String
            let sourceKey: String
            let metric: String
            let unit: String
            let provider: String?
            let deviceModel: String?
            let state: String
            let daysWithData: Int
            let freshnessHours: Double?
            let staleWarning: Bool
            let staleSuppressed: Bool
            let dataQualityScore: Double
            let trend: Trend?
        }

        var id: String { domain }
        let domain: String
        let state: String
        let sourceSelectionRequired: Bool
        let basisSeries: String?
        let staleWarning: Bool
        let staleSuppressed: Bool
        let dataQualityScore: Double
        let dataQualityMeaning: String
        let trend: Series.Trend?
        let exclusions: Exclusions
        let sourceMix: [String]
        let series: [Series]

        var basis: Series? { series.first { $0.seriesKey == basisSeries } }
    }

    let model: Model
    let asOf: Int64
    let asOfCivilDate: String
    let inputDigest: String
    let evidence: Evidence
    let healthspanTrend: HealthspanTrend
    let domains: [Domain]

    var asOfDate: Date { Date(timeIntervalSince1970: TimeInterval(asOf) / 1_000) }
}

nonisolated struct HealthspanTrendClient: Sendable {
    var fetchEligibility: @Sendable () async throws -> HealthspanTrendEligibilityDTO

    static func live(api: BiteAPIClient) -> Self {
        Self(fetchEligibility: { try await api.get("/v1/health-trends/eligibility") })
    }
}
