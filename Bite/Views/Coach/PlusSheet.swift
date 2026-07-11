import SwiftUI
import UniformTypeIdentifiers
import PhotosUI
import SwiftData

struct PlusSheet: View {
    @Bindable var router: BiteRouter
    @Environment(\.modelContext) private var modelContext

    @State private var pickerItem: PhotosPickerItem?
    @State private var showingLabPicker: Bool = false
    @State private var uploading: Bool = false
    @State private var error: String?

    private static let maximumMealPhotoBytes = 5 * 1024 * 1024

    enum Action {
        case healthCheckIn, logFood, trainingPlan, impactAnalysis, predictive, labReport
    }

    private struct Item: Identifiable {
        let id = UUID()
        let systemImage: String
        let label: String
        let sub: String
        let action: Action
    }

    private let items: [Item] = [
        .init(systemImage: "heart.fill", label: "Health check-in", sub: "Log how you feel", action: .healthCheckIn),
        .init(systemImage: "fork.knife", label: "Log food", sub: "Track a meal or ingredient", action: .logFood),
        .init(systemImage: "figure.run", label: "Training plan", sub: "Build or adjust your plan", action: .trainingPlan),
        .init(systemImage: "chart.bar.fill", label: "Nutrition summary", sub: "Review your logged intake", action: .impactAnalysis),
        .init(systemImage: "chart.line.uptrend.xyaxis", label: "Nutrition trend", sub: "Project a logged macro trend", action: .predictive),
        .init(systemImage: "testtube.2", label: "Lab report", sub: "Upload and analyze labs", action: .labReport),
    ]

    var body: some View {
        VStack(spacing: 0) {
            handle
            header
            photoStrip
            list
            if uploading {
                ProgressView("Uploading…")
                    .padding(.bottom, 12)
            }
            if let error {
                Text(error)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.biteRed)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 12)
            }
        }
        .background(Color.white)
        .fileImporter(isPresented: $showingLabPicker, allowedContentTypes: [.pdf, .image], allowsMultipleSelection: false) { result in
            handle(fileImport: result, isLab: true)
        }
        .onChange(of: pickerItem) { _, newValue in
            guard let newValue else { return }
            Task { await handlePhotoPick(newValue) }
        }
    }

    private var handle: some View {
        Capsule()
            .fill(Color(hex: 0xE5E5EA))
            .frame(width: 36, height: 4)
            .padding(.top, 8)
            .padding(.bottom, 4)
    }

    private var header: some View {
        HStack {
            Spacer()
            Text("Add to chat")
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(.biteInk)
            Spacer()
        }
        .overlay(alignment: .trailing) {
            Button { router.closePlusSheet() } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.biteInk)
                    .frame(width: 32, height: 32)
                    .background(Color(hex: 0xF0EFEE), in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close")
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 6)
    }

    private var photoStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                PhotosPicker(selection: $pickerItem, matching: .images) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(.gray.opacity(0.12))
                        Image(systemName: "camera.fill")
                            .font(.system(size: 22, weight: .regular))
                            .foregroundStyle(.secondary)
                    }
                    .frame(width: 70, height: 70)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Choose a meal photo")
            }
        }
        .contentMargins(.horizontal, 16, for: .scrollContent)
        .padding(.vertical, 14)
    }

    private var list: some View {
        VStack(spacing: 0) {
            ForEach(items) { item in
                Button {
                    handle(action: item.action)
                } label: {
                    HStack(spacing: 14) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(.biteRedTint)
                            Image(systemName: item.systemImage)
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(.biteRed)
                        }
                        .frame(width: 32, height: 32)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(item.label)
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(.biteInk)
                            Text(item.sub)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.biteInkFaint)
                        }
                        Spacer()
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 8)
        .padding(.bottom, 24)
    }

    // MARK: Actions

    private func handle(action: Action) {
        switch action {
        case .labReport:
            showingLabPicker = true
        case .logFood:
            router.closePlusSheet()
            router.prefilledChatPrompt = "Log my last meal"
        case .healthCheckIn:
            router.closePlusSheet()
            router.prefilledChatPrompt = "How are you feeling? Log a quick health check-in for me."
        case .trainingPlan:
            router.closePlusSheet()
            router.prefilledChatPrompt = "Build me a 4-week training plan"
        case .impactAnalysis:
            router.closePlusSheet()
            router.prefilledChatPrompt = "Analyze my logged protein intake over the last 14 days"
        case .predictive:
            router.closePlusSheet()
            router.prefilledChatPrompt = "Project my logged protein trend for the next 7 days"
        }
    }

    private func handle(fileImport: Result<[URL], Error>, isLab: Bool) {
        do {
            let urls = try fileImport.get()
            guard let url = urls.first, url.startAccessingSecurityScopedResource() else { return }
            defer { url.stopAccessingSecurityScopedResource() }
            let data = try Data(contentsOf: url)
            if url.pathExtension.lowercased() == "pdf" {
                uploadAndRoute(
                    data: data,
                    kind: .pdf,
                    displayName: url.lastPathComponent,
                    analyzeAsLab: isLab
                )
            } else {
                guard let image = UIImage(data: data),
                      let jpeg = image.jpegData(compressionQuality: 0.9)
                else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                uploadAndRoute(
                    data: jpeg,
                    kind: .image,
                    displayName: normalizedJPEGName(url.lastPathComponent),
                    analyzeAsLab: isLab
                )
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func handlePhotoPick(_ item: PhotosPickerItem) async {
        do {
            guard let data = try await item.loadTransferable(type: Data.self) else { return }
            guard let image = UIImage(data: data) else { throw CocoaError(.fileReadCorruptFile) }
            let jpeg = try Self.mealPhotoData(image)
            await MainActor.run {
                uploadAndRoute(
                    data: jpeg,
                    kind: .image,
                    displayName: "photo.jpg",
                    analyzeAsLab: false,
                    prompt: "Log this attached meal photo. Ask me for the portion or ingredients if the image is ambiguous."
                )
            }
        } catch {
            await MainActor.run { self.error = error.localizedDescription }
        }
    }

    private func normalizedJPEGName(_ original: String) -> String {
        let stem = (original as NSString).deletingPathExtension
        return "\(stem.isEmpty ? "image" : stem).jpg"
    }

    private static func mealPhotoData(_ image: UIImage) throws -> Data {
        let longest = max(image.size.width, image.size.height)
        let scale = longest > 2048 ? 2048 / longest : 1
        let target = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let renderer = UIGraphicsImageRenderer(size: target)
        let resized = renderer.image { _ in image.draw(in: CGRect(origin: .zero, size: target)) }
        guard let data = resized.jpegData(compressionQuality: 0.82) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        guard data.count <= maximumMealPhotoBytes else {
            throw FileUploadValidationError.tooLarge(maximumBytes: maximumMealPhotoBytes)
        }
        return data
    }

    private func uploadAndRoute(
        data: Data,
        kind: FileKind,
        displayName: String,
        analyzeAsLab: Bool,
        prompt: String? = nil
    ) {
        uploading = true
        error = nil
        Task { @MainActor in
            defer { uploading = false }
            do {
                let api = BiteAPIClient(auth: AuthService.shared)
                let svc = FileUploadService(api: api)
                let file = try await svc.upload(data: data, kind: kind, displayName: displayName, in: modelContext)
                if analyzeAsLab {
                    _ = try await svc.analyze(fileId: file.id)
                }
                router.closePlusSheet()
                router.autoSendChatAttachments = [
                    ChatAttachmentRef(fileId: file.id, kind: kind == .pdf ? "pdf" : "image")
                ]
                router.autoSendChatMessage = prompt ?? (analyzeAsLab
                    ? "Read and explain the attached lab report \(displayName)."
                    : "Review the attached file \(displayName) and ask for context if needed.")
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

}
