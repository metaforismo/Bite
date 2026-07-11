import Foundation
import AuthenticationServices

#if canImport(FirebaseAuth)
import FirebaseAuth
import FirebaseCore
#endif

enum AuthProvider: String, Sendable {
    case apple, google, email, anonymous
}

struct AuthSession: Sendable, Equatable {
    let uid: String
    let email: String?
    let displayName: String?
    let provider: AuthProvider
}

/// Concrete Firebase-backed authentication. Every build fails closed when
/// FirebaseAuth has not been provisioned; Bite never synthesizes identity.
@MainActor
final class AuthService: AuthTokenProviding {
    static let shared = AuthService()

    private(set) var session: AuthSession?

    private init() {
        #if canImport(FirebaseAuth)
        guard Self.configureFirebaseIfAvailable() else {
            self.session = nil
            return
        }
        self.session = Self.makeSession(from: Auth.auth().currentUser)
        _ = Auth.auth().addStateDidChangeListener { [weak self] _, user in
            Task { @MainActor in
                self?.setSession(Self.makeSession(from: user))
            }
        }
        #else
        self.session = nil
        #endif
    }

    // MARK: AuthTokenProviding

    func currentIDToken() async throws -> String {
        #if canImport(FirebaseAuth)
        guard FirebaseApp.app() != nil else { throw BiteAPIError.authenticationUnavailable }
        guard let user = Auth.auth().currentUser else { throw BiteAPIError.notAuthenticated }
        return try await user.getIDToken()
        #else
        throw BiteAPIError.authenticationUnavailable
        #endif
    }

    func refreshIDToken() async throws -> String {
        #if canImport(FirebaseAuth)
        guard FirebaseApp.app() != nil else { throw BiteAPIError.authenticationUnavailable }
        guard let user = Auth.auth().currentUser else { throw BiteAPIError.notAuthenticated }
        return try await user.getIDTokenResult(forcingRefresh: true).token
        #else
        throw BiteAPIError.authenticationUnavailable
        #endif
    }

    // MARK: Sign-in flows

    /// Sign in with Apple — uses ASAuthorizationAppleIDProvider, then federates to Firebase Auth.
    func signInWithApple(authorization: ASAuthorization) async throws -> AuthSession {
        #if canImport(FirebaseAuth)
        guard FirebaseApp.app() != nil else { throw BiteAPIError.authenticationUnavailable }
        guard let rawNonce = AppleSignInNonce.shared.consume() else {
            throw BiteAPIError.notAuthenticated
        }
        guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
              let tokenData = credential.identityToken,
              let idToken = String(data: tokenData, encoding: .utf8) else {
            throw BiteAPIError.notAuthenticated
        }
        let firebaseCredential = OAuthProvider.appleCredential(
            withIDToken: idToken,
            rawNonce: rawNonce,
            fullName: credential.fullName
        )
        let result = try await Auth.auth().signIn(with: firebaseCredential)
        let session = AuthSession(
            uid: result.user.uid,
            email: result.user.email,
            displayName: result.user.displayName ?? credential.fullName?.givenName,
            provider: .apple
        )
        setSession(session)
        return session
        #else
        throw BiteAPIError.authenticationUnavailable
        #endif
    }

    func signInWithEmail(_ email: String, password: String) async throws -> AuthSession {
        #if canImport(FirebaseAuth)
        guard FirebaseApp.app() != nil else { throw BiteAPIError.authenticationUnavailable }
        let result = try await Auth.auth().signIn(withEmail: email, password: password)
        let session = AuthSession(uid: result.user.uid, email: result.user.email, displayName: result.user.displayName, provider: .email)
        setSession(session)
        return session
        #else
        throw BiteAPIError.authenticationUnavailable
        #endif
    }

    /// Refreshes Firebase `auth_time` without allowing account switching.
    func reauthenticateWithApple(authorization: ASAuthorization) async throws {
        #if canImport(FirebaseAuth)
        guard FirebaseApp.app() != nil,
              let user = Auth.auth().currentUser,
              let rawNonce = AppleSignInNonce.shared.consume(),
              let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
              let tokenData = credential.identityToken,
              let idToken = String(data: tokenData, encoding: .utf8) else {
            throw BiteAPIError.notAuthenticated
        }
        let originalUID = user.uid
        let firebaseCredential = OAuthProvider.appleCredential(
            withIDToken: idToken,
            rawNonce: rawNonce,
            fullName: nil
        )
        let result = try await user.reauthenticate(with: firebaseCredential)
        guard result.user.uid == originalUID else { throw BiteAPIError.notAuthenticated }
        _ = try await result.user.getIDTokenResult(forcingRefresh: true)
        #else
        throw BiteAPIError.authenticationUnavailable
        #endif
    }

    func reauthenticateWithEmail(password: String) async throws {
        #if canImport(FirebaseAuth)
        guard FirebaseApp.app() != nil,
              let user = Auth.auth().currentUser,
              let email = user.email,
              !password.isEmpty else { throw BiteAPIError.notAuthenticated }
        let credential = EmailAuthProvider.credential(withEmail: email, password: password)
        let originalUID = user.uid
        let result = try await user.reauthenticate(with: credential)
        guard result.user.uid == originalUID else { throw BiteAPIError.notAuthenticated }
        _ = try await result.user.getIDTokenResult(forcingRefresh: true)
        #else
        throw BiteAPIError.authenticationUnavailable
        #endif
    }

    func signOut() throws {
        #if canImport(FirebaseAuth)
        if FirebaseApp.app() != nil { try Auth.auth().signOut() }
        #endif
        setSession(nil)
    }

    #if canImport(FirebaseAuth)
    private static func configureFirebaseIfAvailable() -> Bool {
        if FirebaseApp.app() != nil { return true }
        guard let path = Bundle.main.path(forResource: "GoogleService-Info", ofType: "plist"),
              let options = FirebaseOptions(contentsOfFile: path) else {
            return false
        }
        FirebaseApp.configure(options: options)
        return true
    }

    private static func provider(for user: User) -> AuthProvider {
        if let id = user.providerData.first?.providerID {
            switch id {
            case "apple.com": return .apple
            case "google.com": return .google
            case "password": return .email
            default: return .anonymous
            }
        }
        return .anonymous
    }

    private static func makeSession(from user: User?) -> AuthSession? {
        guard let user else { return nil }
        return AuthSession(
            uid: user.uid,
            email: user.email,
            displayName: user.displayName,
            provider: provider(for: user)
        )
    }
    #endif

    private func setSession(_ newValue: AuthSession?) {
        guard session != newValue else { return }
        session = newValue
        NotificationCenter.default.post(name: .biteAuthSessionDidChange, object: newValue)
    }
}

extension Notification.Name {
    static let biteAuthSessionDidChange = Notification.Name("bite.auth.sessionDidChange")
}

/// Holds the nonce for Sign in with Apple between the request and the Firebase credential.
@MainActor
final class AppleSignInNonce {
    static let shared = AppleSignInNonce()
    private(set) var lastNonce: String?
    private init() {}
    func generate() -> String {
        let nonce = UUID().uuidString + "-" + UUID().uuidString
        lastNonce = nonce
        return nonce
    }

    func consume() -> String? {
        defer { lastNonce = nil }
        return lastNonce
    }
}
