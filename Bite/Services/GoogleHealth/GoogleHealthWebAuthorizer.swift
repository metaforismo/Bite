import AuthenticationServices
import Foundation
import UIKit

nonisolated enum GoogleHealthAuthorizationOutcome: String, Equatable, Sendable {
    case connected
    case denied
    case failed
}

nonisolated enum GoogleHealthAuthorizationError: Error, LocalizedError, Equatable {
    case alreadyInProgress
    case invalidAuthorizationURL
    case expiredAuthorizationSession
    case browserCouldNotStart
    case cancelled
    case invalidCallback
    case callbackAttemptMismatch

    var errorDescription: String? {
        switch self {
        case .alreadyInProgress:
            return "A Google Health connection is already in progress."
        case .invalidAuthorizationURL:
            return "Bite received an invalid Google authorization URL."
        case .expiredAuthorizationSession:
            return "The connection attempt expired. Please try again."
        case .browserCouldNotStart:
            return "The secure Google sign-in window could not open."
        case .cancelled:
            return "Google Health connection was cancelled."
        case .invalidCallback, .callbackAttemptMismatch:
            return "Bite could not verify the Google Health callback. Please try again."
        }
    }
}

nonisolated struct GoogleHealthOAuthCallback: Equatable, Sendable {
    static let scheme = "com.giannicolafrancesco.bite.oauth"
    static let host = "google-health"

    let attemptID: String
    let outcome: GoogleHealthAuthorizationOutcome

    static func parse(_ url: URL, expectedAttemptID: String) throws -> Self {
        guard url.scheme?.lowercased() == scheme,
              url.host?.lowercased() == host,
              url.user == nil,
              url.password == nil,
              url.port == nil,
              url.fragment == nil,
              url.path.isEmpty,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let queryItems = components.queryItems,
              queryItems.count == 2 else {
            throw GoogleHealthAuthorizationError.invalidCallback
        }

        let attempts = queryItems.filter { $0.name == "attempt_id" }.compactMap(\.value)
        let outcomes = queryItems.filter { $0.name == "outcome" }.compactMap(\.value)
        guard attempts.count == 1,
              outcomes.count == 1,
              !attempts[0].isEmpty,
              let outcome = GoogleHealthAuthorizationOutcome(rawValue: outcomes[0]) else {
            throw GoogleHealthAuthorizationError.invalidCallback
        }
        guard timingSafeEqual(attempts[0], expectedAttemptID) else {
            throw GoogleHealthAuthorizationError.callbackAttemptMismatch
        }
        return Self(attemptID: attempts[0], outcome: outcome)
    }

    private static func timingSafeEqual(_ lhs: String, _ rhs: String) -> Bool {
        let left = Array(lhs.utf8)
        let right = Array(rhs.utf8)
        var difference = UInt(left.count ^ right.count)
        let count = max(left.count, right.count)
        for index in 0..<count {
            let leftByte = index < left.count ? left[index] : 0
            let rightByte = index < right.count ? right[index] : 0
            difference |= UInt(leftByte ^ rightByte)
        }
        return difference == 0
    }
}

@MainActor
protocol GoogleHealthAuthorizing: AnyObject {
    func authorize(
        at url: URL,
        expectedAttemptID: String,
        expiresAt: Date
    ) async throws -> GoogleHealthAuthorizationOutcome
}

@MainActor
final class GoogleHealthWebAuthorizer: NSObject, GoogleHealthAuthorizing {
    private var session: ASWebAuthenticationSession?
    private var continuation: CheckedContinuation<GoogleHealthAuthorizationOutcome, Error>?

    func authorize(
        at url: URL,
        expectedAttemptID: String,
        expiresAt: Date
    ) async throws -> GoogleHealthAuthorizationOutcome {
        guard session == nil else {
            throw GoogleHealthAuthorizationError.alreadyInProgress
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == "https",
              components.host?.lowercased() == "accounts.google.com",
              components.path == "/o/oauth2/v2/auth",
              components.user == nil,
              components.password == nil,
              components.port == nil,
              components.fragment == nil else {
            throw GoogleHealthAuthorizationError.invalidAuthorizationURL
        }
        guard expiresAt > Date() else {
            throw GoogleHealthAuthorizationError.expiredAuthorizationSession
        }

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
                let session = ASWebAuthenticationSession(
                    url: url,
                    callbackURLScheme: GoogleHealthOAuthCallback.scheme
                ) { [weak self] callbackURL, error in
                    Task { @MainActor in
                        self?.handleCompletion(
                            callbackURL: callbackURL,
                            error: error,
                            expectedAttemptID: expectedAttemptID
                        )
                    }
                }
                session.presentationContextProvider = self
                session.prefersEphemeralWebBrowserSession = false
                self.session = session
                guard session.start() else {
                    self.finish(.failure(GoogleHealthAuthorizationError.browserCouldNotStart))
                    return
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.cancel()
            }
        }
    }

    private func handleCompletion(callbackURL: URL?, error: Error?, expectedAttemptID: String) {
        if let authError = error as? ASWebAuthenticationSessionError,
           authError.code == .canceledLogin {
            finish(.failure(GoogleHealthAuthorizationError.cancelled))
            return
        }
        if error != nil {
            finish(.failure(GoogleHealthAuthorizationError.invalidCallback))
            return
        }
        guard let callbackURL else {
            finish(.failure(GoogleHealthAuthorizationError.invalidCallback))
            return
        }
        do {
            let callback = try GoogleHealthOAuthCallback.parse(
                callbackURL,
                expectedAttemptID: expectedAttemptID
            )
            finish(.success(callback.outcome))
        } catch {
            finish(.failure(error))
        }
    }

    private func cancel() {
        session?.cancel()
        finish(.failure(GoogleHealthAuthorizationError.cancelled))
    }

    private func finish(_ result: Result<GoogleHealthAuthorizationOutcome, Error>) {
        guard let continuation else { return }
        self.continuation = nil
        session = nil
        continuation.resume(with: result)
    }
}

extension GoogleHealthWebAuthorizer: ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let foregroundScene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else {
            preconditionFailure("ASWebAuthenticationSession requires an active window scene")
        }
        return foregroundScene.windows.first { $0.isKeyWindow }
            ?? foregroundScene.windows.first
            ?? ASPresentationAnchor(windowScene: foregroundScene)
    }
}
