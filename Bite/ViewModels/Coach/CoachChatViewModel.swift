import Foundation
import SwiftData
import SwiftUI

/// Manages a single chat conversation: thread lifecycle, streaming, persistence.
@MainActor
@Observable
final class CoachChatViewModel {
    enum Mode: String { case idle, typed, thinking, response, listening, error }

    var mode: Mode = .idle
    var thread: CoachThread?
    var thinkingSteps: [ThinkingStep] = []
    var streamingText: String = ""
    var isStreaming: Bool = false
    var lastError: String?
    /// Set when a send failed and can be replayed verbatim.
    var canRetry: Bool { pendingSend != nil }
    private var pendingSend: (text: String, attachments: [ChatAttachmentRef], contextHint: String?)?
    var researchCitations: [ResearchCitation] = []
    var activeToolName: String?
    var recentToolActivities: [ToolActivity] = []
    /// Set by the tool_result handler so the chat scroll can render an
    /// inline "View in [tab]" chip without an artifact card. Cleared
    /// after the host view forwards it to BiteRouter.
    var lastInlineReceipt: CoachToolReceipt?

    struct ThinkingStep: Identifiable, Hashable {
        let id = UUID()
        var label: String
        var done: Bool
    }

    struct ResearchCitation: Identifiable, Hashable {
        let id = UUID()
        var title: String
        var url: URL
        var source: String
        var journal: String?
        var publishedAt: String?
    }

    struct ToolActivity: Identifiable, Hashable {
        enum Status: String, Hashable { case running, done, failed }
        let id = UUID()
        var name: String
        var label: String
        var status: Status
        var timestamp: Date = Date()
    }

    private let modelContext: ModelContext
    private let remote: RemoteAIService
    private let auth: AuthTokenProviding
    private var streamTask: Task<Void, Never>?

    init(modelContext: ModelContext, remote: RemoteAIService, auth: AuthTokenProviding) {
        self.modelContext = modelContext
        self.remote = remote
        self.auth = auth
    }

    func openThread(_ thread: CoachThread) {
        streamTask?.cancel()
        streamTask = nil
        self.thread = thread
        thinkingSteps.removeAll()
        streamingText = ""
        researchCitations.removeAll()
        activeToolName = nil
        recentToolActivities.removeAll()
        lastInlineReceipt = nil
        lastError = nil
        isStreaming = false
        mode = thread.messages.isEmpty ? .idle : .response
    }

    func resetForNewThread() {
        streamTask?.cancel()
        streamTask = nil
        thread = nil
        thinkingSteps.removeAll()
        streamingText = ""
        researchCitations.removeAll()
        activeToolName = nil
        recentToolActivities.removeAll()
        lastInlineReceipt = nil
        lastError = nil
        isStreaming = false
        mode = .idle
    }

    func startNewThreadIfNeeded() async {
        guard thread == nil else { return }
        do {
            let dto = try await remote.createThread()
            let local = CoachThread(
                id: dto.id,
                title: dto.title,
                pinned: false,
                lastMessageAt: dto.lastMessageAt,
                createdAt: dto.createdAt,
                firebaseUID: AuthService.shared.session?.uid
            )
            modelContext.insert(local)
            try modelContext.save()
            self.thread = local
        } catch {
            self.lastError = Self.friendlyErrorMessage(error)
            self.mode = .error
        }
    }

    /// Submits a user message + optional photo (already uploaded with a fileId).
    func send(_ text: String, attachments: [ChatAttachmentRef] = [], contextHint: String? = nil) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        streamTask?.cancel()
        streamingText = ""
        thinkingSteps.removeAll()
        researchCitations.removeAll()
        activeToolName = nil
        recentToolActivities.removeAll()
        lastError = nil
        pendingSend = (trimmed, attachments, contextHint)
        mode = .thinking
        isStreaming = true

        streamTask = Task { [weak self] in
            guard let self else { return }
            await self.remote.syncProfileIfNeeded(StorageService.shared.loadProfile())
            await self.startNewThreadIfNeeded()
            guard let thread = self.thread else {
                // Thread creation failed — startNewThreadIfNeeded already set
                // lastError/mode. Reset the composer so the user can retry.
                self.isStreaming = false
                self.activeToolName = nil
                return
            }

            // Persist user message immediately.
            let userMsg = CoachMessage(role: .user, text: trimmed, thread: thread)
            modelContext.insert(userMsg)
            thread.lastMessageAt = Date()
            try? modelContext.save()

            let snapshot = await HealthKitService.shared.snapshot()
            let outboundText: String
            if let hint = contextHint, !hint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                outboundText = "\(hint)\n\nUser message: \(trimmed)"
            } else {
                outboundText = trimmed
            }
            let stream = remote.sendMessage(threadId: thread.id, text: outboundText, attachments: attachments, snapshot: snapshot)

            do {
                var assistantText = ""
                var assistantMessage: CoachMessage?
                for try await event in stream {
                    try Task.checkCancellation()
                    switch event {
                    case .threadId:
                        break
                    case .thinkingStep(let label, let status):
                        if let idx = thinkingSteps.firstIndex(where: { $0.label == label }) {
                            thinkingSteps[idx].done = status == .done
                        } else {
                            thinkingSteps.append(.init(label: label, done: status == .done))
                        }
                    case .textDelta(let chunk):
                        assistantText += chunk
                        streamingText = assistantText
                        if mode != .response { mode = .response }
                    case .toolCall(let name, _):
                        startToolActivity(name)
                    case .toolResult(let name, let resultJSON):
                        finishToolActivity(name, status: .done)
                        if name == "research_science" {
                            researchCitations = Self.decodeResearchCitations(resultJSON)
                        }
                        // Mirror non-food tool outcomes (food goes via the
                        // food_cart artifact path so confirmation can gate
                        // the local write). The dispatcher returns a
                        // receipt the host view forwards to BiteRouter.
                        if let receipt = CoachToolDispatcher.shared.handleToolResult(name: name, resultJSON: resultJSON) {
                            lastInlineReceipt = receipt
                        }
                    case .artifact(let payload):
                        let payloadData = payload.payload.json.data(using: .utf8) ?? Data()
                        let artifact = ArtifactMessage(
                            id: payload.id,
                            role: .assistant,
                            text: assistantText,
                            thread: thread,
                            artifactType: payload.type,
                            payloadJSON: payloadData,
                            version: payload.version
                        )
                        // Update-in-place if the same artifact id already exists (versioned edits).
                        if let existing = thread.messages.compactMap({ $0 as? ArtifactMessage }).first(where: { $0.id == payload.id }) {
                            existing.payloadJSON = payloadData
                            existing.version = payload.version
                            existing.text = assistantText
                        } else {
                            modelContext.insert(artifact)
                        }
                        if payload.type == "phenotypic_age" {
                            persistPhenotypicAgeSnapshot(payloadData)
                        }
                        try? modelContext.save()
                    case .error(let message):
                        failActiveTool()
                        lastError = message
                        mode = .error
                    case .done:
                        activeToolName = nil
                        if !assistantText.isEmpty, assistantMessage == nil {
                            let msg = CoachMessage(role: .assistant, text: assistantText, thread: thread)
                            modelContext.insert(msg)
                            assistantMessage = msg
                        }
                        thread.lastMessageAt = Date()
                        try? modelContext.save()
                        if mode != .error {
                            pendingSend = nil
                        }
                    }
                }
                // Preserve a partial reply if the stream ended without `done`.
                if !assistantText.isEmpty, assistantMessage == nil {
                    let msg = CoachMessage(role: .assistant, text: assistantText, thread: thread)
                    modelContext.insert(msg)
                    try? modelContext.save()
                }
            } catch is CancellationError {
                // Swallow.
            } catch {
                failActiveTool()
                lastError = Self.friendlyErrorMessage(error)
                mode = .error
            }

            isStreaming = false
            activeToolName = nil
            if mode != .error { mode = .idle }
        }
    }

    /// Replays the last failed send verbatim.
    func retryLastSend() {
        guard let pending = pendingSend else { return }
        lastError = nil
        mode = .idle
        send(pending.text, attachments: pending.attachments, contextHint: pending.contextHint)
    }

    func cancelStream() {
        streamTask?.cancel()
        streamTask = nil
        isStreaming = false
        activeToolName = nil
        mode = .idle
    }

    private static func friendlyErrorMessage(_ error: Error) -> String {
        if let apiError = error as? BiteAPIError {
            switch apiError {
            case .configuration(let message):
                return message
            case .authenticationUnavailable:
                return "Secure sign-in is unavailable in this build."
            case .transport:
                return "Couldn't reach the coach. Check your connection and try again."
            case .unauthorized, .notAuthenticated:
                return "Your session expired. Please sign in again."
            case .server(let status, _):
                return "The coach server had a problem (\(status)). Please try again."
            case .decoding, .streamMalformed, .unknown:
                return "Something went wrong. Please try again."
            }
        }
        if (error as? URLError) != nil {
            return "Couldn't reach the coach. Check your connection and try again."
        }
        return "Something went wrong. Please try again."
    }

    /// Keep the Biology tab and the chat artifact on the same source of truth.
    /// The server remains authoritative; this is a local projection keyed by
    /// model version, source report, and computation timestamp.
    private func persistPhenotypicAgeSnapshot(_ data: Data) {
        struct Payload: Decodable {
            let value: Double
            let chronologicalAge: Int
            let modelId: String
            let modelVersion: Int
            let labReportId: String
            let labTakenAt: Double
            let computedAt: Double
            let inputDigest: String
        }
        guard let payload = try? JSONDecoder.bite.decode(Payload.self, from: data) else { return }
        let computedAt = Date(timeIntervalSince1970: payload.computedAt / 1000)
        let sourceTakenAt = Date(timeIntervalSince1970: payload.labTakenAt / 1000)
        let snapshots = (try? modelContext.fetch(FetchDescriptor<BiologicalAgeSnapshot>())) ?? []
        if let existing = snapshots.first(where: {
            $0.modelId == payload.modelId &&
            $0.modelVersion == payload.modelVersion &&
            $0.inputDigest == payload.inputDigest
        }) {
            existing.chronologicalAge = payload.chronologicalAge
            existing.biologicalAge = payload.value
            existing.sourceTakenAt = sourceTakenAt
            return
        }
        // A corrected DOB or source extraction creates a new digest for the
        // same immutable specimen. Supersede the local projection so Biology
        // cannot render two trend points at one collection time; D1 retains
        // the full audit history.
        if let superseded = snapshots.first(where: {
            $0.modelId == payload.modelId &&
            $0.modelVersion == payload.modelVersion &&
            $0.sourceLabReportId == payload.labReportId
        }) {
            superseded.computedAt = computedAt
            superseded.chronologicalAge = payload.chronologicalAge
            superseded.biologicalAge = payload.value
            superseded.sourceTakenAt = sourceTakenAt
            superseded.inputDigest = payload.inputDigest
            return
        }
        modelContext.insert(BiologicalAgeSnapshot(
            computedAt: computedAt,
            chronologicalAge: payload.chronologicalAge,
            biologicalAge: payload.value,
            confidence: 1,
            breakdown: .empty,
            modelId: payload.modelId,
            modelVersion: payload.modelVersion,
            sourceLabReportId: payload.labReportId,
            sourceTakenAt: sourceTakenAt,
            inputDigest: payload.inputDigest
        ))
    }

    private func startToolActivity(_ name: String) {
        activeToolName = name
        if let idx = recentToolActivities.firstIndex(where: { $0.name == name && $0.status == .running }) {
            recentToolActivities[idx].timestamp = Date()
        } else {
            recentToolActivities.insert(
                ToolActivity(name: name, label: Self.friendlyToolLabel(name), status: .running),
                at: 0
            )
        }
        recentToolActivities = Array(recentToolActivities.prefix(4))
    }

    private func finishToolActivity(_ name: String, status: ToolActivity.Status) {
        if let idx = recentToolActivities.firstIndex(where: { $0.name == name }) {
            recentToolActivities[idx].status = status
            recentToolActivities[idx].timestamp = Date()
        } else {
            recentToolActivities.insert(
                ToolActivity(name: name, label: Self.friendlyToolLabel(name), status: status),
                at: 0
            )
        }
        if activeToolName == name {
            activeToolName = nil
        }
        recentToolActivities = Array(recentToolActivities.prefix(4))
    }

    private func failActiveTool() {
        guard let activeToolName else { return }
        finishToolActivity(activeToolName, status: .failed)
    }

    private static func decodeResearchCitations(_ json: String) -> [ResearchCitation] {
        guard let data = json.data(using: .utf8) else { return [] }
        struct Payload: Decodable {
            struct Source: Decodable {
                let title: String
                let url: URL
                let source: String
                let journal: String?
                let publishedAt: String?
            }
            let sources: [Source]
        }
        guard let payload = try? JSONDecoder().decode(Payload.self, from: data) else { return [] }
        return payload.sources.map {
            ResearchCitation(
                title: $0.title,
                url: $0.url,
                source: $0.source,
                journal: $0.journal,
                publishedAt: $0.publishedAt
            )
        }
    }

    private static func friendlyToolLabel(_ name: String) -> String {
        switch name {
        case "research_science": return "Researching papers"
        case "searchMemories": return "Checking memory"
        case "addMemory": return "Saving a memory"
        case "addFoodEntry": return "Logging food"
        case "correctFoodEntry": return "Updating the meal"
        case "addDrink": return "Logging the drink"
        case "setActivityStatus": return "Updating status"
        case "addCycleEntry": return "Logging cycle data"
        case "add_lab_report": return "Reading lab file"
        case "get_biomarkers": return "Loading biomarkers"
        case "proposePlan": return "Building plan"
        case "proposeWorkout": return "Designing a workout"
        case "completeWorkout": return "Saving workout"
        case "addWeightEntry": return "Saving weight"
        case "getProfile": return "Reading your profile"
        case "getDayLog": return "Reading today's log"
        case "getRange": return "Pulling recent history"
        case "getHealthSnapshot": return "Reading today's vitals"
        case "getDrinkLog": return "Reading today's drinks"
        case "getActivityStatus": return "Checking your status"
        case "getCycleData": return "Reading cycle data"
        case "getCycleInsight": return "Analyzing your cycle"
        case "analyzeImpact": return "Analyzing impact"
        case "analyzeImpactByTag": return "Analyzing habit impact"
        case "predict": return "Forecasting metrics"
        case "computeBiologicalAge": return "Checking the Phenotypic Age panel"
        case "classifyJournalEntry": return "Tagging the journal entry"
        case "scheduleCheckIn": return "Scheduling a check-in"
        default:
            let words = name
                .replacingOccurrences(of: "_", with: " ")
                .replacingOccurrences(
                    of: "([a-z0-9])([A-Z])",
                    with: "$1 $2",
                    options: .regularExpression
                )
            return words.prefix(1).uppercased() + words.dropFirst().lowercased()
        }
    }
}
