import Foundation
import Observation

@MainActor
@Observable
final class GoogleHealthConnectionModel {
    enum DevicesPhase: Equatable {
        case idle
        case loading
        case loaded(PairedHealthDevicesDTO)
        case unavailable(String)
    }
    enum Phase: Equatable {
        case idle
        case loading
        case disconnected
        case authorizing
        case connected(GoogleHealthConnectionDTO)
        case reauthorizationRequired(GoogleHealthConnectionDTO)
        case disconnecting
        case revocationPending(GoogleHealthConnectionDTO?)
        case failed(String)
    }

    private(set) var phase: Phase = .idle
    private(set) var isSyncing = false
    private(set) var syncMessage: String?
    private(set) var devicesPhase: DevicesPhase = .idle

    private let client: GoogleHealthConnectionClient
    private let authorizer: any GoogleHealthAuthorizing
    private var requestGeneration = 0
    private var devicesGeneration = 0

    init(
        client: GoogleHealthConnectionClient,
        authorizer: any GoogleHealthAuthorizing
    ) {
        self.client = client
        self.authorizer = authorizer
    }

    static func live() -> GoogleHealthConnectionModel {
        GoogleHealthConnectionModel(
            client: .live(api: BiteAPIClient(auth: AuthService.shared)),
            authorizer: GoogleHealthWebAuthorizer()
        )
    }

    #if DEBUG
    /// Deterministic, local-only connection state for XCUITest navigation.
    /// It never creates credentials, observations, or a backend session.
    static func uiTestDisconnected() -> GoogleHealthConnectionModel {
        let disconnected = GoogleHealthConnectionDTO(
            status: .disconnected,
            connectedAt: nil,
            lastSyncAt: nil,
            grantedScopes: [],
            missingScopes: [],
            errorCode: nil
        )
        return GoogleHealthConnectionModel(
            client: GoogleHealthConnectionClient(
                fetchStatus: { disconnected },
                createAuthorizationSession: { throw CancellationError() },
                disconnect: { _ in throw CancellationError() }
            ),
            authorizer: GoogleHealthWebAuthorizer()
        )
    }
    #endif

    var isBusy: Bool {
        if isSyncing { return true }
        switch phase {
        case .loading, .authorizing, .disconnecting:
            return true
        default:
            return false
        }
    }

    func load() async {
        guard !isSyncing else { return }
        let generation = nextGeneration()
        let failureFallback = stablePhaseForCancellation
        phase = .loading
        await fetchAuthoritativeStatus(generation: generation, failureFallback: failureFallback)
        if case .connected = phase { await loadPairedDevices() }
    }

    func loadPairedDevices() async {
        guard case .connected = phase else {
            devicesPhase = .idle
            return
        }
        devicesGeneration += 1
        let request = devicesGeneration
        let previous = devicesPhase
        devicesPhase = .loading
        do {
            let response = try await client.fetchPairedDevices()
            guard request == devicesGeneration else { return }
            guard response.schemaVersion == 1 else {
                devicesPhase = .unavailable("Device data uses a newer format. Update Bite to view it.")
                return
            }
            devicesPhase = .loaded(response)
        } catch is CancellationError {
            guard request == devicesGeneration else { return }
            switch previous {
            case .loading: devicesPhase = .idle
            default: devicesPhase = previous
            }
            return
        } catch {
            guard request == devicesGeneration else { return }
            devicesPhase = .unavailable("Paired device details aren’t available right now.")
        }
    }

    func connect() async {
        guard !isBusy else { return }
        let generation = nextGeneration()
        let cancellationPhase = stablePhaseForCancellation
        phase = .authorizing

        do {
            let authorization = try await client.createAuthorizationSession()
            guard authorization.expirationDate > Date() else {
                throw GoogleHealthAuthorizationError.expiredAuthorizationSession
            }
            _ = try await authorizer.authorize(
                at: authorization.authorizationURL,
                expectedAttemptID: authorization.attemptID,
                expiresAt: authorization.expirationDate
            )
            // The custom callback is only a one-time wake-up signal. Connection
            // truth and granted scopes always come from the authenticated API.
            await fetchAuthoritativeStatus(generation: generation, failureFallback: cancellationPhase)
            if case .connected = phase {
                await syncNow()
            }
        } catch is CancellationError {
            guard generation == requestGeneration else { return }
            phase = cancellationPhase
        } catch GoogleHealthAuthorizationError.cancelled {
            guard generation == requestGeneration else { return }
            phase = cancellationPhase
        } catch {
            // A browser callback can be malformed or race a backend completion.
            // Reconcile once with the server before showing an error, but never
            // infer connection from the callback outcome itself.
            do {
                let status = try await client.fetchStatus()
                guard generation == requestGeneration else { return }
                if status.status == .disconnected {
                    phase = .failed(Self.userFacingMessage(for: error))
                } else {
                    apply(status)
                }
            } catch {
                guard generation == requestGeneration else { return }
                phase = .failed(Self.userFacingMessage(for: error))
            }
        }
    }

    func syncNow() async {
        guard !isBusy, case .connected = phase else { return }
        let generation = nextGeneration()
        isSyncing = true
        syncMessage = nil
        defer { isSyncing = false }
        do {
            let response = try await client.sync()
            guard generation == requestGeneration else { return }
            let blocked = response.results.first { $0.status == "blocked" || $0.status == "retry_wait" }
            if let blocked {
                syncMessage = "Sync paused for \(Self.readableDataType(blocked.dataType)). Bite preserved its cursor and will retry safely."
            } else if response.pagesUsed == 0 {
                syncMessage = "No new Google Health pages were available."
            } else {
                let accepted = response.results.reduce(0) { $0 + $1.accepted }
                let deleted = response.results.reduce(0) { $0 + $1.deleted }
                syncMessage = "Processed \(response.pagesUsed) page\(response.pagesUsed == 1 ? "" : "s"), imported \(accepted) changes\(deleted > 0 ? " and removed \(deleted) deleted records" : "")."
            }
            await fetchAuthoritativeStatus(generation: generation, failureFallback: phase)
            if case .connected = phase { await loadPairedDevices() }
        } catch {
            guard generation == requestGeneration else { return }
            syncMessage = Self.userFacingMessage(for: error)
        }
    }

    func disconnectAndDeleteImportedData() async {
        guard !isBusy else { return }
        let generation = nextGeneration()
        phase = .disconnecting
        do {
            let response = try await client.disconnect(true)
            guard generation == requestGeneration else { return }
            switch response.status {
            case .disconnected:
                guard response.deletedImportedData, response.googleRevocationConfirmed else {
                    phase = .failed("Google Health disconnected, but Bite could not confirm revocation and deletion of imported data. Refresh to verify the final state.")
                    return
                }
                phase = .disconnected
                devicesPhase = .idle
            case .revocationPending:
                let status = try? await client.fetchStatus()
                guard generation == requestGeneration else { return }
                phase = .revocationPending(status)
            case .connected, .reauthorizationRequired, .unknown:
                phase = .failed("Google Health returned an unexpected disconnect status. Refresh and try again.")
            }
        } catch {
            guard generation == requestGeneration else { return }
            phase = .failed(Self.userFacingMessage(for: error))
        }
    }

    private func fetchAuthoritativeStatus(generation: Int, failureFallback: Phase) async {
        do {
            let status = try await client.fetchStatus()
            guard generation == requestGeneration else { return }
            apply(status)
        } catch is CancellationError {
            return
        } catch {
            guard generation == requestGeneration else { return }
            switch failureFallback {
            case .connected, .reauthorizationRequired, .revocationPending:
                phase = failureFallback
            default:
                phase = .failed(Self.userFacingMessage(for: error))
            }
        }
    }

    private func apply(_ status: GoogleHealthConnectionDTO) {
        switch status.status {
        case .disconnected:
            phase = .disconnected
        case .connected:
            // Treat partial consent as actionable even if an older backend
            // reports the broad connection as active.
            phase = status.missingScopes.isEmpty
                ? .connected(status)
                : .reauthorizationRequired(status)
        case .reauthorizationRequired:
            phase = .reauthorizationRequired(status)
        case .revocationPending:
            phase = .revocationPending(status)
        case .unknown:
            phase = .failed("Bite received an unsupported Google Health connection state. Update the app and try again.")
        }
    }

    private func nextGeneration() -> Int {
        requestGeneration += 1
        return requestGeneration
    }

    private var stablePhaseForCancellation: Phase {
        switch phase {
        case .connected, .reauthorizationRequired, .revocationPending, .disconnected:
            return phase
        default:
            return .disconnected
        }
    }

    private static func userFacingMessage(for error: Error) -> String {
        if let localized = error as? LocalizedError,
           let description = localized.errorDescription,
           !description.isEmpty {
            return description
        }
        return "Bite couldn't update the Google Health connection. Check your connection and try again."
    }

    private static func readableDataType(_ value: String) -> String {
        switch value {
        case "heart-rate": return "heart rate"
        case "body-fat": return "body fat"
        default: return value
        }
    }
}
