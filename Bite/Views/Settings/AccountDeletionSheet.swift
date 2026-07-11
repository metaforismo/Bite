import AuthenticationServices
import CryptoKit
import SwiftUI

struct AccountDeletionSheet: View {
    let provider: AuthProvider
    let finishLocalCleanup: () async throws -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var confirmation = ""
    @State private var password = ""
    @State private var isWorking = false
    @State private var cloudDeleted = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("This revokes Bite's Google Health access, deletes Bite's cloud records, encrypted files, vector data, Firebase identity, and then clears this device. It does not delete source data held by Apple Health, Google Health, or Fitbit.")
                        .font(.subheadline)
                } header: {
                    Text("Permanent account deletion")
                }

                Section {
                    TextField("Type DELETE", text: $confirmation)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                    if provider == .email {
                        SecureField("Current password", text: $password)
                            .textContentType(.password)
                    }
                } footer: {
                    Text("Recent authentication is required. A resumable deletion receipt is used until every Bite-owned store is cleared.")
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                    }
                }

                Section {
                    actionControl
                }
            }
            .navigationTitle("Delete account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(isWorking)
                }
            }
            .interactiveDismissDisabled(isWorking)
            .onAppear {
                cloudDeleted = AccountDeletionRecoveryStore.load()?.cloudCompleted == true
            }
        }
    }

    @ViewBuilder
    private var actionControl: some View {
        if cloudDeleted {
            Button("Retry local cleanup", role: .destructive) {
                Task { await finishCleanupOnly() }
            }
            .disabled(isWorking)
        } else if provider == .apple {
            SignInWithAppleButton(.continue) { request in
                let nonce = AppleSignInNonce.shared.generate()
                request.nonce = sha256(nonce)
            } onCompletion: { result in
                Task { await reauthenticateAppleAndDelete(result) }
            }
            .signInWithAppleButtonStyle(.black)
            .frame(height: 48)
            .clipShape(.capsule)
            .disabled(!isConfirmed || isWorking)
            .opacity(isConfirmed ? 1 : 0.45)
            .accessibilityLabel("Reauthenticate with Apple and permanently delete Bite account")
        } else if provider == .email {
            Button("Reauthenticate and delete", role: .destructive) {
                Task { await reauthenticateEmailAndDelete() }
            }
            .disabled(!isConfirmed || password.isEmpty || isWorking)
        } else {
            Text("This sign-in provider cannot be reauthenticated by this Bite build. Contact support; no deletion has been started.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }

        if isWorking {
            HStack {
                ProgressView()
                Text(cloudDeleted ? "Clearing this device…" : "Deleting Bite account data…")
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var isConfirmed: Bool {
        confirmation.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == "DELETE"
    }

    private func reauthenticateAppleAndDelete(_ result: Result<ASAuthorization, Error>) async {
        guard isConfirmed else { return }
        await perform {
            try await AuthService.shared.reauthenticateWithApple(authorization: try result.get())
        }
    }

    private func reauthenticateEmailAndDelete() async {
        guard isConfirmed else { return }
        await perform {
            try await AuthService.shared.reauthenticateWithEmail(password: password)
        }
    }

    private func perform(reauthenticate: () async throws -> Void) async {
        isWorking = true
        errorMessage = nil
        do {
            try await reauthenticate()
            guard let uid = AuthService.shared.session?.uid else { throw BiteAPIError.notAuthenticated }
            try await CloudPrivacyService.shared.deleteAccount(currentUID: uid)
            cloudDeleted = true
            try await finishLocalCleanup()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
        isWorking = false
    }

    private func finishCleanupOnly() async {
        isWorking = true
        errorMessage = nil
        do {
            try await finishLocalCleanup()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
        isWorking = false
    }

    private func sha256(_ input: String) -> String {
        SHA256.hash(data: Data(input.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
    }
}
