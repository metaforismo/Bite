import Foundation
import UIKit
import SwiftData

struct FileUploadResponse: Decodable, Sendable {
    let fileId: UUID
    let uploadUrl: URL
}

struct FileAnalyzeResponse: Decodable, Sendable {
    let fileId: UUID
    let labReportId: UUID?
    let status: String          // "queued" | "processing" | "complete" | "failed"
}

enum FileUploadValidationError: LocalizedError, Sendable {
    case empty
    case tooLarge(maximumBytes: Int)

    var errorDescription: String? {
        switch self {
        case .empty:
            return "The selected file is empty."
        case .tooLarge(let maximumBytes):
            return "The selected file exceeds the \(maximumBytes / 1_048_576) MB upload limit."
        }
    }
}

enum FileKind: String, Sendable {
    case pdf, image
    var mimeType: String {
        switch self {
        case .pdf: return "application/pdf"
        case .image: return "image/jpeg"
        }
    }
}

/// Two-step upload + analyze flow:
/// 1. POST /v1/files/upload-url -> presigned R2 URL + fileId
/// 2. PUT bytes through the authenticated worker, which validates and encrypts
///    them before R2 storage
/// 3. POST /v1/files/{id}/analyze -> kicks off lab parsing job
@MainActor
final class FileUploadService {
    static let maximumUploadBytes = 12 * 1024 * 1024

    let api: BiteAPIClient

    init(api: BiteAPIClient) {
        self.api = api
    }

    func upload(data: Data, kind: FileKind, displayName: String, in context: ModelContext) async throws -> SDFile {
        guard !data.isEmpty else { throw FileUploadValidationError.empty }
        guard data.count <= Self.maximumUploadBytes else {
            throw FileUploadValidationError.tooLarge(maximumBytes: Self.maximumUploadBytes)
        }
        struct Body: Encodable {
            let mimeType: String
            let displayName: String
            let sizeBytes: Int
        }
        let resp: FileUploadResponse = try await api.post(
            "/v1/files/upload-url",
            body: Body(mimeType: kind.mimeType, displayName: displayName, sizeBytes: data.count)
        )

        // The upload proxy sits behind Firebase auth like every /v1 route.
        try await api.authorizedPUT(url: resp.uploadUrl, data: data, contentType: kind.mimeType)

        let row = SDFile(
            id: resp.fileId,
            r2Key: "users/uploads/\(resp.fileId.uuidString)",
            displayName: displayName,
            mimeType: kind.mimeType,
            sizeBytes: data.count,
            uploadedAt: Date(),
            folder: "Health Records"
        )
        context.insert(row)
        try context.save()
        return row
    }

    func analyze(fileId: UUID) async throws -> FileAnalyzeResponse {
        try await api.postEmpty("/v1/files/\(fileId.uuidString.lowercased())/analyze")
    }

    /// Convenience: upload + analyze in one call. Returns the SDFile + analyze response.
    func uploadAndAnalyze(image: UIImage, displayName: String, in context: ModelContext) async throws -> (SDFile, FileAnalyzeResponse) {
        guard let data = image.jpegData(compressionQuality: 0.85) else {
            throw BiteAPIError.unknown
        }
        let file = try await upload(data: data, kind: .image, displayName: displayName, in: context)
        let analyze = try await analyze(fileId: file.id)
        return (file, analyze)
    }

    func uploadAndAnalyze(pdf: Data, displayName: String, in context: ModelContext) async throws -> (SDFile, FileAnalyzeResponse) {
        let file = try await upload(data: pdf, kind: .pdf, displayName: displayName, in: context)
        let analyze = try await analyze(fileId: file.id)
        return (file, analyze)
    }
}
