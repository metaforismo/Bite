import XCTest

@MainActor
final class BiteUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments += ["-bite-ui-testing", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
    }

    func testPrimaryTabsAreReachableAndSelected() throws {
        app.launch()
        let home = app.buttons["homeTab.home"]
        XCTAssertTrue(home.waitForExistence(timeout: 8))
        XCTAssertTrue(home.isSelected)

        let biology = app.buttons["homeTab.biology"]
        XCTAssertTrue(biology.waitForExistence(timeout: 8))
        XCTAssertEqual(biology.label, "Biology")

        if waitUntilHittable(biology, timeout: 8) {
            biology.tap()
        } else {
            let elementFrame = biology.frame
            let windowFrame = app.windows.firstMatch.frame
            // The observed iOS 26.2 infrastructure failure invalidates the
            // entire window geometry. An invalid element inside a healthy
            // window is an app accessibility regression and must still fail.
            let hasProvenGeometryBug = isInvalidAccessibilityFrame(windowFrame)
            guard hasProvenGeometryBug else {
                XCTFail("Biology was not hittable despite valid accessibility geometry: \(elementFrame)")
                return
            }

            XCTContext.runActivity(named: "iOS 26 simulator accessibility geometry fallback") { activity in
                let evidence = "Biology frame: \(elementFrame)\nWindow frame: \(windowFrame)"
                let attachment = XCTAttachment(data: Data(evidence.utf8), uniformTypeIdentifier: "public.plain-text")
                attachment.name = "Invalid accessibility geometry"
                attachment.lifetime = .keepAlways
                activity.add(attachment)
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.68, dy: 0.94)).tap()
            }
        }
        XCTAssertTrue(app.descendants(matching: .any)["biology.unifiedHealth"].waitForExistence(timeout: 8))
        XCTAssertTrue(biology.isSelected)
    }

    func testGoogleHealthSettingsFlowAtAccessibilityTextSize() throws {
        app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityExtraExtraExtraLarge"]
        app.launch()

        let account = app.buttons["today.account"]
        XCTAssertTrue(account.waitForExistence(timeout: 8))
        XCTAssertTrue(account.isHittable)
        account.tap()

        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 8))
        let sources = app.descendants(matching: .any)["settings.healthSources"]
        scrollToAndTap(sources)

        let google = app.descendants(matching: .any)["healthSource.googleHealth"]
        scrollToAndTap(google)

        XCTAssertTrue(app.navigationBars["Google Health"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.descendants(matching: .any)["googleHealth.connect"].waitForExistence(timeout: 8))
    }

    private func scrollToAndTap(_ element: XCUIElement, maxSwipes: Int = 8) {
        var remaining = maxSwipes
        while (!element.exists || !element.isHittable) && remaining > 0 {
            app.swipeUp()
            remaining -= 1
        }
        XCTAssertTrue(element.exists)
        XCTAssertTrue(element.isHittable)
        element.tap()
    }

    private func waitUntilHittable(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let predicate = NSPredicate(format: "isHittable == true")
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: element)
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
    }

    private func isInvalidAccessibilityFrame(_ frame: CGRect) -> Bool {
        !frame.origin.x.isFinite
            || !frame.origin.y.isFinite
            || !frame.size.width.isFinite
            || !frame.size.height.isFinite
            || frame.size.width <= 0
            || frame.size.height <= 0
    }

    func testLaunchPerformance() throws {
        measure(metrics: [XCTApplicationLaunchMetric()]) {
            app.launch()
        }
    }
}
