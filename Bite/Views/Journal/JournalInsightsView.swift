import SwiftUI

struct JournalInsightsView: View {
    var body: some View {
        ContentUnavailableView {
            Label("Building your evidence", systemImage: "chart.xyaxis.line")
        } description: {
            Text("Keep logging contributors. Bite will show an impact only after enough paired health observations are available.")
        }
        .accessibilityIdentifier("journalInsights.insufficientData")
    }
}
