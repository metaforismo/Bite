import Foundation
import Testing
@testable import Bite

struct GoogleHealthConnectionTests {
    @Test func callbackAcceptsOnlyExpectedOpaqueAttempt() throws {
        let url = try #require(URL(string: "com.giannicolafrancesco.bite.oauth://google-health?attempt_id=opaque-123&outcome=connected"))
        let callback = try GoogleHealthOAuthCallback.parse(url, expectedAttemptID: "opaque-123")
        #expect(callback.attemptID == "opaque-123")
        #expect(callback.outcome == .connected)
    }

    @Test(arguments: [
        "com.giannicolafrancesco.bite.oauth://google-health?attempt_id=wrong&outcome=connected",
        "com.giannicolafrancesco.bite.oauth://google-health?attempt_id=expected&outcome=connected&admin=true",
        "com.giannicolafrancesco.bite.oauth://google-health?attempt_id=expected&attempt_id=expected&outcome=connected",
        "com.giannicolafrancesco.bite.oauth://google-health?attempt_id=expected",
        "com.giannicolafrancesco.bite.oauth://google-health?attempt_id=expected&outcome=unknown",
        "com.giannicolafrancesco.bite.oauth://google-health/path?attempt_id=expected&outcome=connected",
        "com.giannicolafrancesco.bite.oauth://attacker?attempt_id=expected&outcome=connected",
        "https://google-health?attempt_id=expected&outcome=connected",
    ])
    func callbackRejectsForgedOrAmbiguousURLs(rawURL: String) throws {
        let url = try #require(URL(string: rawURL))
        var rejected = false
        do {
            _ = try GoogleHealthOAuthCallback.parse(url, expectedAttemptID: "expected")
        } catch {
            rejected = true
        }
        #expect(rejected)
    }

    @MainActor
    @Test func webAuthorizerRejectsPhishingAuthorizationHostBeforeOpeningBrowser() async throws {
        let authorizer = GoogleHealthWebAuthorizer()
        let phishingURL = try #require(URL(string: "https://accounts.google.com.attacker.example/o/oauth2/v2/auth?client_id=x"))
        do {
            _ = try await authorizer.authorize(
                at: phishingURL,
                expectedAttemptID: "attempt",
                expiresAt: Date().addingTimeInterval(60)
            )
            Issue.record("Expected the phishing authorization URL to be rejected")
        } catch let error as GoogleHealthAuthorizationError {
            #expect(error == .invalidAuthorizationURL)
        }
    }

    @MainActor
    @Test func callbackOutcomeCannotForgeConnectedBackendState() async throws {
        let authorizer = StubGoogleHealthAuthorizer(outcome: .connected)
        let client = GoogleHealthConnectionClient(
            fetchStatus: { Self.connection(status: .disconnected) },
            createAuthorizationSession: { Self.authorizationSession() },
            disconnect: { _ in Self.disconnect(status: .disconnected) }
        )
        let model = GoogleHealthConnectionModel(client: client, authorizer: authorizer)

        await model.connect()

        #expect(model.phase == .disconnected)
        #expect(authorizer.authorizationCount == 1)
    }

    @MainActor
    @Test func partialScopesRequireReauthorizationEvenIfBackendSaysConnected() async {
        let connection = Self.connection(
            status: .connected,
            grantedScopes: ["health.sleep.read"],
            missingScopes: ["health.heart_rate.read"]
        )
        let client = GoogleHealthConnectionClient(
            fetchStatus: { connection },
            createAuthorizationSession: { Self.authorizationSession() },
            disconnect: { _ in Self.disconnect(status: .disconnected) }
        )
        let model = GoogleHealthConnectionModel(
            client: client,
            authorizer: StubGoogleHealthAuthorizer(outcome: .connected)
        )

        await model.load()

        #expect(model.phase == .reauthorizationRequired(connection))
    }

    @MainActor
    @Test func staleStatusRequestCannotOverwriteNewerState() async {
        let sequence = StatusSequence()
        let client = GoogleHealthConnectionClient(
            fetchStatus: { await sequence.next() },
            createAuthorizationSession: { Self.authorizationSession() },
            disconnect: { _ in Self.disconnect(status: .disconnected) }
        )
        let model = GoogleHealthConnectionModel(
            client: client,
            authorizer: StubGoogleHealthAuthorizer(outcome: .connected)
        )

        let first = Task { await model.load() }
        await sequence.waitUntilPending(1)
        let second = Task { await model.load() }
        await sequence.waitUntilPending(2)

        let connected = Self.connection(status: .connected)
        await sequence.resume(index: 1, with: connected)
        await second.value
        await sequence.resume(index: 0, with: Self.connection(status: .disconnected))
        await first.value

        #expect(model.phase == .connected(connected))
    }

    @MainActor
    @Test func transientRefreshFailurePreservesKnownConnectedState() async {
        let connected = Self.connection(status: .connected)
        let sequence = ThrowingStatusSequence(first: connected)
        let client = GoogleHealthConnectionClient(
            fetchStatus: { try await sequence.next() },
            createAuthorizationSession: { Self.authorizationSession() },
            disconnect: { _ in Self.disconnect(status: .disconnected) }
        )
        let model = GoogleHealthConnectionModel(
            client: client,
            authorizer: StubGoogleHealthAuthorizer(outcome: .connected)
        )

        await model.load()
        #expect(model.phase == .connected(connected))
        await model.load()
        #expect(model.phase == .connected(connected))
    }

    @MainActor
    @Test func explicitSyncUsesBackendAndReloadsAuthoritativeStatus() async {
        let connected = Self.connection(status: .connected)
        let counter = SyncCounter()
        let client = GoogleHealthConnectionClient(
            fetchStatus: { connected },
            createAuthorizationSession: { Self.authorizationSession() },
            disconnect: { _ in Self.disconnect(status: .disconnected) },
            sync: {
                await counter.increment()
                return GoogleHealthSyncDTO(
                    results: [.init(
                        dataType: "steps", status: "completed", pages: 1,
                        accepted: 2, duplicates: 0, deleted: 1, errorCode: nil
                    )],
                    pagesUsed: 1,
                    pageBudget: 4
                )
            }
        )
        let model = GoogleHealthConnectionModel(
            client: client,
            authorizer: StubGoogleHealthAuthorizer(outcome: .connected)
        )

        await model.load()
        await model.syncNow()

        #expect(await counter.value == 1)
        #expect(model.phase == .connected(connected))
        #expect(model.syncMessage?.contains("imported 2 changes") == true)
        #expect(model.syncMessage?.contains("removed 1 deleted records") == true)
    }

    @MainActor
    @Test func refreshDuringSyncCannotLeaveBusyLatchSet() async {
        let connected = Self.connection(status: .connected)
        let controlled = ControlledGoogleHealthSync()
        let client = GoogleHealthConnectionClient(
            fetchStatus: { connected },
            createAuthorizationSession: { Self.authorizationSession() },
            disconnect: { _ in Self.disconnect(status: .disconnected) },
            sync: { await controlled.next() }
        )
        let model = GoogleHealthConnectionModel(
            client: client,
            authorizer: StubGoogleHealthAuthorizer(outcome: .connected)
        )
        await model.load()

        let sync = Task { await model.syncNow() }
        await controlled.waitUntilPending()
        await model.load() // refresh is ignored while the owned sync is active
        #expect(model.isSyncing)
        await controlled.resume(with: GoogleHealthSyncDTO(
            results: [.init(
                dataType: "steps", status: "completed", pages: 1,
                accepted: 1, duplicates: 0, deleted: 0, errorCode: nil
            )],
            pagesUsed: 1,
            pageBudget: 4
        ))
        await sync.value

        #expect(!model.isSyncing)
        #expect(model.phase == .connected(connected))
    }

    @Test func connectionDTOUsesEpochMilliseconds() throws {
        let data = Data(#"{"status":"connected","connectedAt":1000,"lastSyncAt":2000,"grantedScopes":[],"missingScopes":[]}"#.utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let decoded = try decoder.decode(GoogleHealthConnectionDTO.self, from: data)
        #expect(decoded.connectedDate == Date(timeIntervalSince1970: 1))
        #expect(decoded.lastSyncDate == Date(timeIntervalSince1970: 2))
    }

    @Test func connectionDTOFailsSafeForFutureStatus() throws {
        let data = Data(#"{"status":"future_state","connectedAt":null,"lastSyncAt":null,"grantedScopes":[],"missingScopes":[]}"#.utf8)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        #expect(try decoder.decode(GoogleHealthConnectionDTO.self, from: data).status == .unknown)
    }

    @Test func releaseAPIConfigurationFailsClosed() throws {
        for value in [
            nil,
            "",
            "http://localhost:8787",
            "https://localhost",
            "http://api.example.com",
            "https://user:password@api.example.com",
            "https://api.bite.example/v1",
        ] as [String?] {
            var rejected = false
            do {
                _ = try BiteAPIConfig.validate(value, allowLocalDevelopment: false)
            } catch {
                rejected = true
            }
            #expect(rejected)
        }

        let production = try BiteAPIConfig.validate("https://api.bite.example", allowLocalDevelopment: false)
        #expect(production.absoluteString == "https://api.bite.example")
    }

    @Test func debugAPIConfigurationOnlyAllowsInsecureLocalhost() throws {
        let local = try BiteAPIConfig.validate(nil, allowLocalDevelopment: true)
        #expect(local.absoluteString == "http://localhost:8787")

        var rejected = false
        do {
            _ = try BiteAPIConfig.validate(
                "http://api.example.com",
                allowLocalDevelopment: true
            )
        } catch {
            rejected = true
        }
        #expect(rejected)
    }

    nonisolated private static func connection(
        status: GoogleHealthConnectionStatus,
        grantedScopes: [String] = [],
        missingScopes: [String] = []
    ) -> GoogleHealthConnectionDTO {
        GoogleHealthConnectionDTO(
            status: status,
            connectedAt: status == .connected ? 1_000 : nil,
            lastSyncAt: nil,
            grantedScopes: grantedScopes,
            missingScopes: missingScopes,
            errorCode: nil
        )
    }

    nonisolated private static func authorizationSession() -> GoogleHealthAuthorizationSessionDTO {
        GoogleHealthAuthorizationSessionDTO(
            authorizationURL: URL(string: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test")!,
            attemptID: "opaque-attempt",
            expiresAt: Int64(Date().addingTimeInterval(60).timeIntervalSince1970 * 1_000)
        )
    }

    nonisolated private static func disconnect(status: GoogleHealthConnectionStatus) -> GoogleHealthDisconnectDTO {
        GoogleHealthDisconnectDTO(
            status: status,
            deletedImportedData: true,
            googleRevocationConfirmed: status == .disconnected
        )
    }
}

@MainActor
private final class StubGoogleHealthAuthorizer: GoogleHealthAuthorizing {
    let outcome: GoogleHealthAuthorizationOutcome
    private(set) var authorizationCount = 0

    init(outcome: GoogleHealthAuthorizationOutcome) {
        self.outcome = outcome
    }

    func authorize(
        at url: URL,
        expectedAttemptID: String,
        expiresAt: Date
    ) async throws -> GoogleHealthAuthorizationOutcome {
        authorizationCount += 1
        return outcome
    }
}

private actor StatusSequence {
    private var continuations: [Int: CheckedContinuation<GoogleHealthConnectionDTO, Never>] = [:]
    private var nextIndex = 0

    func next() async -> GoogleHealthConnectionDTO {
        let index = nextIndex
        nextIndex += 1
        return await withCheckedContinuation { continuation in
            continuations[index] = continuation
        }
    }

    func waitUntilPending(_ count: Int) async {
        while continuations.count < count {
            await Task.yield()
        }
    }

    func resume(index: Int, with status: GoogleHealthConnectionDTO) {
        continuations.removeValue(forKey: index)?.resume(returning: status)
    }
}

private enum TestConnectionFailure: Error, Sendable {
    case offline
}

private actor SyncCounter {
    private(set) var value = 0
    func increment() { value += 1 }
}

private actor ControlledGoogleHealthSync {
    private var continuation: CheckedContinuation<GoogleHealthSyncDTO, Never>?

    func next() async -> GoogleHealthSyncDTO {
        await withCheckedContinuation { continuation = $0 }
    }

    func waitUntilPending() async {
        while continuation == nil { await Task.yield() }
    }

    func resume(with response: GoogleHealthSyncDTO) {
        continuation?.resume(returning: response)
        continuation = nil
    }
}

private actor ThrowingStatusSequence {
    private let first: GoogleHealthConnectionDTO
    private var calls = 0

    init(first: GoogleHealthConnectionDTO) {
        self.first = first
    }

    func next() throws -> GoogleHealthConnectionDTO {
        defer { calls += 1 }
        if calls == 0 { return first }
        throw TestConnectionFailure.offline
    }
}
