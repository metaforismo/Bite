import Foundation
import Observation

@MainActor
@Observable
final class UnifiedHealthPresentationModel {
    enum Phase: Equatable {
        case idle
        case loading
        case loaded(UnifiedHealthPresentationDTO)
        case unavailable(String)
    }

    private(set) var phase: Phase = .idle
    private let client: UnifiedHealthPresentationClient
    private var generation = 0

    init(client: UnifiedHealthPresentationClient = .live(api: BiteAPIClient(auth: AuthService.shared))) {
        self.client = client
    }

    func load(forceRefresh: Bool = false) async {
        generation += 1
        let request = generation
        let previous = phase
        if case .loaded = previous { } else { phase = .loading }
        do {
            let presentation = try await client.fetchPresentation(forceRefresh: forceRefresh)
            guard request == generation else { return }
            guard presentation.schemaVersion == 1 else {
                phase = .unavailable("Health data uses a newer format. Update Bite to view it.")
                return
            }
            phase = .loaded(presentation)
        } catch is CancellationError {
            guard request == generation else { return }
            phase = Self.stablePhase(after: previous)
            return
        } catch {
            guard request == generation else { return }
            if case .loaded = previous {
                // Keep the last server-selected result visible. A transient
                // refresh failure must not erase known source attribution.
                phase = previous
            } else {
                phase = .unavailable("Health data couldn’t be refreshed. On-device Apple Health values may still be shown while sync is pending.")
            }
        }
    }

    private static func stablePhase(after previous: Phase) -> Phase {
        switch previous {
        case .loading: return .idle
        default: return previous
        }
    }

    var presentation: UnifiedHealthPresentationDTO? {
        guard case .loaded(let value) = phase else { return nil }
        return value
    }

    func metric(_ names: String...) -> UnifiedHealthMetricDTO? {
        presentation?.metrics.first { names.contains($0.metric) }
    }
}
