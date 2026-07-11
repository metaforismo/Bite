import Foundation
import Observation

@MainActor
@Observable
final class HealthspanTrendModel {
    enum Phase: Equatable {
        case idle
        case loading
        case loaded(HealthspanTrendEligibilityDTO)
        case unavailable(message: String)
    }

    private(set) var phase: Phase = .idle
    private let client: HealthspanTrendClient
    private var requestGeneration = 0

    init(client: HealthspanTrendClient = .live(api: BiteAPIClient(auth: AuthService.shared))) {
        self.client = client
    }

    func load() async {
        requestGeneration += 1
        let generation = requestGeneration
        if case .loaded = phase { } else { phase = .loading }
        do {
            let result = try await client.fetchEligibility()
            guard generation == requestGeneration else { return }
            phase = .loaded(result)
        } catch is CancellationError {
            return
        } catch {
            guard generation == requestGeneration else { return }
            // Eligibility is optional context. A network or auth failure must
            // never be presented as a zero score or as insufficient biology.
            phase = .unavailable(message: "Trend data couldn’t be refreshed. Your existing health data is unchanged.")
        }
    }
}
