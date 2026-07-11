import Foundation
import SwiftData

/// Local lineage needed to turn HealthKit deletions into immutable server
/// tombstones. It belongs to the user-data schema and is erased on sign-out.
@Model
final class SDAppleHealthObservationLedger {
    @Attribute(.unique) var key: String
    var descriptorKey: String
    var externalID: String
    var observationData: Data

    init(key: String, descriptorKey: String, externalID: String, observationData: Data) {
        self.key = key
        self.descriptorKey = descriptorKey
        self.externalID = externalID
        self.observationData = observationData
    }
}
