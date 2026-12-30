import XCTest

@MainActor final class ShowcaseUITests: XCTestCase {
    private var app: XCUIApplication!
    override func setUp() async throws { continueAfterFailure = true }

    private func open(_ args: [String] = [], size: String? = nil, dark: Bool = true) {
        app = XCUIApplication()
        app.launchArguments = args + [dark ? "-dark" : "-light"] + (size.map { ["-UIPreferredContentSizeCategoryName", $0] } ?? [])
        XCUIDevice.shared.appearance = dark ? .dark : .light
        app.launch()
        XCTAssertTrue(app.buttons["SuiteShowcaseBuy"].waitForExistence(timeout: 40))
        XCTAssertTrue(app.staticTexts["SuiteRenewalLine"].waitForExistence(timeout: 20))
        sleep(1)
    }
    private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot()); a.name = "\(UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : ProcessInfo.processInfo.environment["DEMO_DEVICE"] ?? "phone")-\(name)"; a.lifetime = .keepAlways; add(a)
    }
    private func assertBuyingIsInView(_ line: UInt = #line) {
        let screen = app.windows.firstMatch.frame
        for (n, e) in [("buy", app.buttons["SuiteShowcaseBuy"]), ("terms", app.staticTexts["SuiteRenewalLine"]), ("restore", app.buttons["SuiteShowcaseRestore"]),
                       ("Terms of Use", app.descendants(matching: .any)["SuiteShowcaseTerms"].firstMatch), ("Privacy Policy", app.descendants(matching: .any)["SuiteShowcasePrivacy"].firstMatch), ("close", app.buttons["SuiteShowcaseClose"])] {
            XCTAssertTrue(e.exists && screen.contains(e.frame) && e.isHittable, "\(n) is in view: \(e.exists ? "\(e.frame)" : "missing") in \(screen)", line: line)
        }
    }

    func testPacks() {
        open(); shot("packs-1-first"); assertBuyingIsInView()
        XCTAssertTrue(app.buttons["SuiteOffer.all"].isSelected)
        let page = app.scrollViews["SuiteShowcasePage"].firstMatch
        for i in 2...4 { page.swipeUp(velocity: .slow); sleep(1); shot("packs-\(i)"); assertBuyingIsInView() }
        let pack = app.buttons.matching(identifier: "SuitePack.p1").allElementsBoundByIndex.last { $0.isHittable }
        pack?.tap(); sleep(1); shot("packs-5-picked")
        if pack != nil { XCTAssertTrue(app.buttons["SuiteShowcaseBuy"].label.contains("Harbor")) }
        let bundle = app.buttons["SuiteBundle.suite"].firstMatch
        // On a small phone the middle of the page is behind the buy panel, so the drag starts above it, and "hittable" is not enough.
        func drag(_ from: Double, _ to: Double) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: from)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: to))); sleep(1)
        }
        func clear() -> Bool { bundle.isHittable && (app.frame.width > 700 || bundle.frame.maxY < app.buttons["SuiteShowcaseBuy"].frame.minY - 90) }
        for _ in 0..<12 where !clear() { drag(0.5, 0.25) }
        shot("packs-6-end"); print("AUDIT|bundle|\(bundle.isHittable)|\(bundle.frame)|\(app.buttons["SuiteShowcaseBuy"].frame)")
        bundle.tap(); sleep(1); shot("packs-7-bundle"); assertBuyingIsInView()
        XCTAssertTrue(app.staticTexts["SuiteRenewalLine"].label.contains("$80.00"))
        app.buttons["SuiteShowcaseBack"].tap(); sleep(1)
        XCTAssertTrue(app.buttons["SuiteOffer.all"].isSelected)
        app.buttons["SuiteShowcaseBuy"].tap(); sleep(2); shot("packs-8-bought")
        XCTAssertFalse(app.buttons["SuiteOffer.all"].exists, "what was bought is no longer for sale")
    }
    func testSubscriptionsLight() { open(["-subs"], dark: false); shot("subs-light"); assertBuyingIsInView(); XCTAssertTrue(app.buttons["SuiteOffer.y"].isSelected) }
    func testFocusAndFreePick() {
        open(["-focus"]); shot("focus"); assertBuyingIsInView(); XCTAssertTrue(app.buttons["SuiteOffer.p1"].isSelected)
        app.buttons["SuiteShowcaseFreePick"].tap(); sleep(1); shot("freepick-asks")
        app.buttons["SuiteShowcaseFreePickConfirm"].firstMatch.tap(); sleep(1); shot("freepick-done")
        XCTAssertFalse(app.buttons["SuiteShowcaseFreePick"].exists); XCTAssertFalse(app.buttons["SuiteOffer.p1"].exists)
        XCTAssertTrue(app.buttons["SuiteOffer.all"].isSelected)
    }
    func testLargeText() {
        open(["-subs"], size: "UICTContentSizeCategoryAccessibilityXL", dark: false); shot("large-1")
        let page = app.scrollViews["SuiteShowcasePage"].firstMatch
        for i in 2...4 { page.swipeUp(velocity: .slow); sleep(1); shot("large-\(i)") }
        for _ in 0..<14 where !app.descendants(matching: .any)["SuiteShowcasePrivacy"].firstMatch.isHittable { page.swipeUp() }
        shot("large-end"); XCTAssertTrue(app.descendants(matching: .any)["SuiteShowcasePrivacy"].firstMatch.isHittable); XCTAssertTrue(app.buttons["SuiteShowcaseBuy"].isHittable)
    }
    func testXXXL() {
        open(size: "UICTContentSizeCategoryXXXL"); shot("xxxl")
        // On a small phone the terms and links move into the page.
        if app.windows.firstMatch.frame.height >= 750 { assertBuyingIsInView() } else { XCTAssertTrue(app.buttons["SuiteShowcaseBuy"].isHittable) }
    }
    func testLandscape() { open(["-subs"]); XCUIDevice.shared.orientation = .landscapeLeft; sleep(2); shot("landscape"); assertBuyingIsInView(); XCUIDevice.shared.orientation = .portrait }
    func testGerman() { open(["-subs", "-AppleLanguages", "(de)", "-AppleLocale", "de_DE"]); shot("german"); XCTAssertTrue(app.staticTexts["SuiteRenewalLine"].label.contains("automatisch")) }
    func testAudit() throws {
        for (args, dark) in [(["-still"], true), (["-still", "-subs"], false)] {
            open(args, dark: dark)
            try app.performAccessibilityAudit(for: [.contrast, .hitRegion, .sufficientElementDescription, .trait, .textClipped]) { issue in
                XCTContext.runActivity(named: "AUDIT \(issue.auditType) \(issue.compactDescription) \(issue.element?.label ?? "-") \(issue.element?.frame ?? .zero)") { _ in }
                print("AUDIT|\(dark ? "dark" : "light")|\(issue.compactDescription)|\(issue.element?.label ?? "-")|\(issue.element?.frame ?? .zero)")
                return true
            }
        }
    }
}
