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
        XCTAssertTrue(biology.isHittable)
        biology.tap()
        XCTAssertTrue(app.otherElements["biology.unifiedHealth"].waitForExistence(timeout: 8))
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
        let sources = app.buttons["Manage health sources"]
        XCTAssertTrue(sources.waitForExistence(timeout: 8))
        scrollToAndTap(sources)

        let google = app.buttons["Google Health"]
        XCTAssertTrue(google.waitForExistence(timeout: 8))
        XCTAssertTrue(google.isHittable)
        google.tap()

        XCTAssertTrue(app.navigationBars["Google Health"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["Connect Google Health"].waitForExistence(timeout: 8))
    }

    private func scrollToAndTap(_ element: XCUIElement, maxSwipes: Int = 8) {
        var remaining = maxSwipes
        while !element.isHittable && remaining > 0 {
            app.swipeUp()
            remaining -= 1
        }
        XCTAssertTrue(element.isHittable)
        element.tap()
    }

    @MainActor
    func testLaunchPerformance() throws {
        measure(metrics: [XCTApplicationLaunchMetric()]) {
            app.launch()
        }
    }
}
