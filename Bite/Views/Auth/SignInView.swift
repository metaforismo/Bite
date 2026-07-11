import SwiftUI
import AuthenticationServices
import CryptoKit

struct SignInView: View {
    let onSignedIn: (AuthSession) -> Void
    @State private var error: String?
    @State private var email = ""
    @State private var password = ""
    @State private var isWorking = false

    var body: some View {
        ZStack {
            BiteGradientBackground(style: .today)
                .ignoresSafeArea()
            VStack(alignment: .leading, spacing: 24) {
                Spacer()
                VStack(alignment: .leading, spacing: 8) {
                    Image("BiteLogo")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 56, height: 56)
                        .clipShape(.rect(cornerRadius: 14, style: .continuous))
                    Text("Sign in to Bite")
                        .font(.system(size: 28, weight: .heavy))
                        .tracking(-0.6)
                        .foregroundStyle(.biteInk)
                    Text("Bite syncs your conversations, memories, files, and lab reports across devices.")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(.biteInkMuted)
                }

                VStack(spacing: 10) {
                    SignInWithAppleButton(.signIn) { request in
                        let nonce = AppleSignInNonce.shared.generate()
                        request.requestedScopes = [.fullName, .email]
                        request.nonce = sha256(nonce)
                    } onCompletion: { result in
                        Task { await handleApple(result: result) }
                    }
                    .signInWithAppleButtonStyle(.black)
                    .frame(height: 48)
                    .clipShape(Capsule())

                    TextField("Email", text: $email)
                        .textContentType(.emailAddress)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .textFieldStyle(.roundedBorder)
                    SecureField("Password", text: $password)
                        .textContentType(.password)
                        .textFieldStyle(.roundedBorder)
                    Button("Sign in with email") {
                        Task { await handleEmail() }
                    }
                    .buttonStyle(.borderedProminent)
                    .frame(maxWidth: .infinity)
                    .disabled(email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || password.isEmpty || isWorking)

                }

                if let error {
                    Text(error)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.biteRed)
                }

                Spacer()
                Text("By continuing you agree to Bite's Terms and Privacy. Bite is a personalized health navigator, not a medical device.")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.biteInkFaint)
            }
            .padding(.horizontal, 28)
            .padding(.vertical, 36)
        }
    }

    private func handleApple(result: Result<ASAuthorization, Error>) async {
        do {
            let session = try await AuthService.shared.signInWithApple(authorization: try result.get())
            onSignedIn(session)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func handleEmail() async {
        isWorking = true
        defer { isWorking = false }
        do {
            let session = try await AuthService.shared.signInWithEmail(
                email.trimmingCharacters(in: .whitespacesAndNewlines),
                password: password
            )
            onSignedIn(session)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func sha256(_ input: String) -> String {
        SHA256.hash(data: Data(input.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
    }
}
