import Foundation
import UIKit

enum AIServiceError: LocalizedError {
    case networkUnavailable
    case serverError(statusCode: Int)
    case rateLimited
    case invalidResponse
    case timeout

    var errorDescription: String? {
        switch self {
        case .networkUnavailable:
            return "No connection available. Your data is saved locally."
        case .serverError(let code):
            return "Server error (\(code)). Try again shortly."
        case .rateLimited:
            return "Too many requests. Wait a few seconds."
        case .invalidResponse:
            return "Invalid response. Try again."
        case .timeout:
            return "Request timed out. Check your connection."
        }
    }
}

enum AIServiceStatus: Equatable, Sendable {
    case online
    case offline
    case degraded(String)
}

protocol AIServiceProtocol: Sendable {
    func analyzeFoodEntry(_ text: String) async throws -> (NutritionInfo, String?, [String]?)
    func analyzePhoto(_ image: UIImage, context: String?) async throws -> (String, NutritionInfo, String?, [String]?)
    func correctEntry(original: FoodEntry, correction: String) async throws -> (NutritionInfo, String?, [String]?)
    var status: AIServiceStatus { get }
}

#if DEBUG
/// Preview-only unavailable service. It never invents nutrition values.
final class PreviewAIService: AIServiceProtocol, @unchecked Sendable {
    let status: AIServiceStatus = .offline

    func analyzeFoodEntry(_ text: String) async throws -> (NutritionInfo, String?, [String]?) {
        throw AIServiceError.networkUnavailable
    }

    func analyzePhoto(_ image: UIImage, context: String?) async throws -> (String, NutritionInfo, String?, [String]?) {
        throw AIServiceError.networkUnavailable
    }

    func correctEntry(original: FoodEntry, correction: String) async throws -> (NutritionInfo, String?, [String]?) {
        throw AIServiceError.networkUnavailable
    }
}
#endif
