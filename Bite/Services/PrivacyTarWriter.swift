import CryptoKit
import Foundation

nonisolated struct PrivacyArchiveEntryMetadata: Codable, Sendable, Equatable {
    let path: String
    let mediaType: String
    let byteCount: Int64
    let sha256: String
}

/// Minimal POSIX ustar writer. It writes every source incrementally and keeps
/// only entry metadata in memory, avoiding the multiple full-size copies made
/// by a base64 JSON container.
nonisolated final class PrivacyTarWriter: @unchecked Sendable {
    private let handle: FileHandle
    private var finalized = false

    init(destination: URL) throws {
        FileManager.default.createFile(atPath: destination.path, contents: nil)
        handle = try FileHandle(forWritingTo: destination)
    }

    deinit { try? handle.close() }

    func append(
        path: String,
        mediaType: String,
        data: Data,
        modifiedAt: Date = .now
    ) throws -> PrivacyArchiveEntryMetadata {
        try writeHeader(path: path, size: Int64(data.count), modifiedAt: modifiedAt)
        try handle.write(contentsOf: data)
        try writePadding(size: Int64(data.count))
        return .init(
            path: path,
            mediaType: mediaType,
            byteCount: Int64(data.count),
            sha256: SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        )
    }

    func append(
        path: String,
        mediaType: String,
        fileURL: URL
    ) throws -> PrivacyArchiveEntryMetadata {
        let values = try fileURL.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
        let size = Int64(try requiredFileSize(values.fileSize, path: fileURL.path))
        try writeHeader(path: path, size: size, modifiedAt: values.contentModificationDate ?? .now)
        let source = try FileHandle(forReadingFrom: fileURL)
        defer { try? source.close() }
        var hasher = SHA256()
        var written: Int64 = 0
        while let chunk = try source.read(upToCount: 1024 * 1024), !chunk.isEmpty {
            try handle.write(contentsOf: chunk)
            hasher.update(data: chunk)
            written += Int64(chunk.count)
        }
        guard written == size else { throw CocoaError(.fileReadCorruptFile) }
        try writePadding(size: size)
        return .init(
            path: path,
            mediaType: mediaType,
            byteCount: size,
            sha256: hasher.finalize().map { String(format: "%02x", $0) }.joined()
        )
    }

    func finalize() throws {
        guard !finalized else { return }
        try handle.write(contentsOf: Data(count: 1024))
        try handle.synchronize()
        try handle.close()
        finalized = true
    }

    private func writeHeader(path: String, size: Int64, modifiedAt: Date) throws {
        guard let name = path.data(using: .utf8), name.count <= 100, size >= 0 else {
            throw CocoaError(.fileWriteInvalidFileName)
        }
        var header = Data(count: 512)
        header.replaceSubrange(0..<name.count, with: name)
        writeOctal(0o644, into: &header, offset: 100, length: 8)
        writeOctal(0, into: &header, offset: 108, length: 8)
        writeOctal(0, into: &header, offset: 116, length: 8)
        writeOctal(UInt64(size), into: &header, offset: 124, length: 12)
        writeOctal(UInt64(max(0, modifiedAt.timeIntervalSince1970)), into: &header, offset: 136, length: 12)
        header.replaceSubrange(148..<156, with: Data(repeating: 0x20, count: 8))
        header[156] = 0x30
        header.replaceSubrange(257..<263, with: Data("ustar\0".utf8))
        header.replaceSubrange(263..<265, with: Data("00".utf8))
        let checksum = header.reduce(0) { $0 + UInt64($1) }
        let checksumText = String(format: "%06llo\0 ", checksum)
        header.replaceSubrange(148..<156, with: Data(checksumText.utf8))
        try handle.write(contentsOf: header)
    }

    private func writePadding(size: Int64) throws {
        let remainder = Int(size % 512)
        if remainder != 0 { try handle.write(contentsOf: Data(count: 512 - remainder)) }
    }

    private func writeOctal(_ value: UInt64, into data: inout Data, offset: Int, length: Int) {
        let digits = String(value, radix: 8)
        let padded = String(repeating: "0", count: max(0, length - digits.count - 1)) + digits + "\0"
        data.replaceSubrange(offset..<(offset + length), with: Data(padded.suffix(length).utf8))
    }

    private func requiredFileSize(_ value: Int?, path: String) throws -> Int {
        guard let value, value >= 0 else {
            throw NSError(domain: NSCocoaErrorDomain, code: CocoaError.fileReadUnknown.rawValue,
                          userInfo: [NSFilePathErrorKey: path])
        }
        return value
    }
}
