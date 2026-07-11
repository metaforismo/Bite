import Foundation
import Observation

@MainActor
@Observable
final class AppleHealthSyncModel {
    enum Phase: Equatable {
        case idle
        case loading
        case ready(AppleHealthSyncReport)
        case requestingAccess
        case syncing(AppleHealthSyncReport?)
        case failed(String, AppleHealthSyncReport?)
    }

    private(set) var phase: Phase = .idle
    private let service: AppleHealthSyncService

    init(service: AppleHealthSyncService = .shared) {
        self.service = service
    }

    var report: AppleHealthSyncReport? {
        switch phase {
        case .ready(let report): return report
        case .syncing(let report), .failed(_, let report): return report
        default: return nil
        }
    }

    var isBusy: Bool {
        switch phase {
        case .loading, .requestingAccess, .syncing: return true
        default: return false
        }
    }

    func load() async {
        phase = .loading
        phase = .ready(await service.report())
    }

    func requestAccessAndSync(profile: UserProfile) async -> Bool {
        let previous = report
        phase = .requestingAccess
        guard await HealthKitService.shared.requestAuthorization() else {
            phase = .failed("Apple Health access could not be requested. Try again from Settings.", previous)
            return false
        }
        return await sync(profile: profile)
    }

    @discardableResult
    func sync(profile: UserProfile) async -> Bool {
        let previous = report
        phase = .syncing(previous)
        do {
            phase = .ready(try await service.sync(profile: profile))
            return true
        } catch {
            phase = .failed(Self.message(for: error), await service.report())
            return false
        }
    }

    private static func message(for error: Error) -> String {
        if let localized = error as? LocalizedError,
           let description = localized.errorDescription,
           !description.isEmpty {
            return description
        }
        return "Bite couldn't sync Apple Health. Your previous data and sync position were preserved."
    }
}
