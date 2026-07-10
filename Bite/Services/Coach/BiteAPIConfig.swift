import Foundation

nonisolated enum BiteAPIConfigurationError: Error, LocalizedError, Equatable {
    case missingReleaseURL
    case invalidURL
    case insecureReleaseURL

    var errorDescription: String? {
        switch self {
        case .missingReleaseURL:
            return "Bite's production API URL is not configured."
        case .invalidURL:
            return "Bite's API URL is invalid."
        case .insecureReleaseURL:
            return "Bite's production API URL must use HTTPS and cannot point to localhost."
        }
    }
}

enum BiteAPIConfig {
    static var resolvedBaseURL: Result<URL, BiteAPIConfigurationError> {
        let raw = Bundle.main.object(forInfoDictionaryKey: "BITE_API_BASE_URL") as? String
        #if DEBUG
        return resolve(raw, allowLocalDevelopment: true)
        #else
        return resolve(raw, allowLocalDevelopment: false)
        #endif
    }

    private static func resolve(
        _ rawValue: String?,
        allowLocalDevelopment: Bool
    ) -> Result<URL, BiteAPIConfigurationError> {
        do {
            return .success(try validate(rawValue, allowLocalDevelopment: allowLocalDevelopment))
        } catch let error as BiteAPIConfigurationError {
            return .failure(error)
        } catch {
            return .failure(.invalidURL)
        }
    }

    nonisolated static func validate(
        _ rawValue: String?,
        allowLocalDevelopment: Bool
    ) throws -> URL {
        let trimmed = rawValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let unresolvedBuildSetting = trimmed.hasPrefix("$(") && trimmed.hasSuffix(")")
        if trimmed.isEmpty || unresolvedBuildSetting {
            if allowLocalDevelopment {
                return URL(string: "http://localhost:8787")!
            }
            throw BiteAPIConfigurationError.missingReleaseURL
        }

        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil,
              components.path.isEmpty || components.path == "/",
              let url = components.url else {
            throw BiteAPIConfigurationError.invalidURL
        }

        let localHosts = ["localhost", "127.0.0.1", "::1"]
        let isLocal = localHosts.contains(host) || host.hasSuffix(".localhost")
        if allowLocalDevelopment, scheme == "http", isLocal {
            return url
        }
        guard scheme == "https", !isLocal else {
            throw BiteAPIConfigurationError.insecureReleaseURL
        }
        return url
    }
}
