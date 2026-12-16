// Drop this file into an app's UI-test target (not part of the package build) and call it from a test that opens the paywall.
// It fails when the renewal and cancel terms, Restore or the legal links are below the fold on the first screen (App Review 3.1.2(c)).
import XCTest

enum SuitePaywallLayoutCheck {
    /// `app` must already be showing the Miller Suite paywall with its real plan list.
    static func assertTermsOnFirstScreen(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let renewal = app.staticTexts["SuiteRenewalLine"]
        XCTAssertTrue(renewal.waitForExistence(timeout: 30), "the renewal line is on the paywall", file: file, line: line)
        let screen = app.windows.firstMatch.frame
        func onScreen(_ e: XCUIElement, _ name: String) {
            XCTAssertTrue(e.exists, "\(name) exists", file: file, line: line)
            XCTAssertTrue(screen.contains(e.frame), "\(name) is on the first screen without scrolling: \(e.frame) vs \(screen)", file: file, line: line)
            XCTAssertTrue(e.isHittable, "\(name) is not covered", file: file, line: line)
        }
        onScreen(renewal, "the renewal and cancel line")
        onScreen(app.buttons["Restore purchases"], "Restore purchases")
        onScreen(app.links["Terms of Use"], "Terms of Use")
        onScreen(app.links["Privacy Policy"], "Privacy Policy")
    }
}
