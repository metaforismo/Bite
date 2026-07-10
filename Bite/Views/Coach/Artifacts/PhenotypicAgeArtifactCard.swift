import SwiftUI

private struct PhenotypicAgeArtifactPayload: Decodable {
    let title: String
    let value: Double
    let chronologicalAge: Int
    let unit: String
    let dataCoverage: Double
    let modelLabel: String
    let modelId: String
    let modelVersion: Int
    let labReportId: String
    let labTakenAt: Double
    let computedAt: Double
    let inputDigest: String
    let disclaimer: String
}

struct PhenotypicAgeArtifactCard: View {
    let artifact: ArtifactMessage

    private var payload: PhenotypicAgeArtifactPayload? {
        try? JSONDecoder.bite.decode(PhenotypicAgeArtifactPayload.self, from: artifact.payloadJSON)
    }

    var body: some View {
        Group {
            if let payload {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 7) {
                        Image(systemName: "testtube.2")
                            .foregroundStyle(.biteRed)
                        Text(payload.title)
                            .font(.system(size: 13, weight: .heavy))
                            .foregroundStyle(.biteInk)
                        Spacer()
                        Text("9/9 model inputs")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(.biteRingRecovery)
                    }

                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Text(payload.value, format: .number.precision(.fractionLength(1)))
                            .font(.system(size: 44, weight: .heavy, design: .rounded))
                            .monospacedDigit()
                            .foregroundStyle(.biteInk)
                        Text(payload.unit)
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(.biteInkMuted)
                    }

                    Text(deltaCopy(payload))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.biteInk)

                    Divider().opacity(0.5)

                    Text(payload.modelLabel)
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(.biteInkMuted)
                    Text(payload.disclaimer)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.biteInkFaint)
                }
                .padding(16)
            } else {
                Text("Phenotypic Age result could not be decoded.")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.biteInkMuted)
                    .padding(16)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.white, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(Color.black.opacity(0.04), lineWidth: 1)
        )
    }

    private func deltaCopy(_ payload: PhenotypicAgeArtifactPayload) -> String {
        let delta = payload.value - Double(payload.chronologicalAge)
        if abs(delta) < 0.05 { return "Aligned with chronological age" }
        return String(
            format: "%.1f years %@ than chronological age",
            abs(delta),
            delta < 0 ? "lower" : "higher"
        )
    }
}
