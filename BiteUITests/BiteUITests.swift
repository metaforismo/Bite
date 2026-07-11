import XCTest

final class BiteUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments += ["-bite-ui-testing", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
    }

    @MainActor
    func testPrimaryTabsAreReachableAndSelected() throws {
        app.launch()
        let home = app.buttons["homeTab.home"]
        XCTAssertTrue(home.waitForExistence(timeout: 8))
        XCTAssertTrue(home.isSelected)

        let biology = app.buttons["homeTab.biology"]
        XCTAssertTrue(biology.waitForExistence(timeout: 8))
        XCTAssertTrue(waitUntilHittable(biology, timeout: 8))
        biology.tap()
        XCTAssertTrue(app.descendants(matching: .any)["biology.unifiedHealth"].waitForExistence(timeout: 8))
        XCTAssertTrue(biology.isSelected)
    }

    @MainActor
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

    @MainActor
    func testLaunchPerformance() throws {
        measure(metrics: [XCTApplicationLaunchMetric()]) {
            app.launch()
        }
    }
}
