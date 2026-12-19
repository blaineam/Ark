import Testing
import Foundation
@testable import MillerSuite

/// The Ultimate Lifetime surfaces: how the shared paywall classifies the product, what every app must list for sale,
/// and the copy rules (no prices in the public package, nothing that pitches a subscription for a one-time purchase).
@Suite struct LifetimePaywallTests {
    @Test func aLifetimeProductIsItsOwnPlanKindNeverMonthly() {
        let lifetime = SuitePaywallModel.suiteShape(of: "org.example.ExampleUtil.suite.ultimate.lifetime")
        #expect(lifetime?.tier == .ultimate)
        #expect(lifetime?.kind == .lifetime)
        #expect(SuitePaywallModel.suiteShape(of: "org.example.ExampleUtil.suite.ultimate.yearly")?.kind == .yearly)
        #expect(SuitePaywallModel.suiteShape(of: "org.example.ExampleUtil.suite.suite.monthly")?.kind == .monthly)
        #expect(SuitePaywallModel.suiteShape(of: "org.example.ExampleUtil.pro") == nil)
        // Only Ultimate has a lifetime: the others never parse, so they can never be listed as one.
        #expect(SuitePaywallModel.suiteShape(of: "org.example.ExampleUtil.suite.suite.lifetime") == nil)
        #expect(SuitePaywallModel.suiteShape(of: "org.example.parlor.suite.playerwon.lifetime") == nil)
    }

    #if canImport(StoreKit)
    @Test func everyFamilyListsTheLifetimeForUltimateOnly() {
        for family in [AppFamily.utility, .game] {
            let ids = StoreKitSuiteSource.productIDs(bundleID: "org.example.ExampleUtil", family: family)
            let lifetimes = ids.filter { SuiteProductID.parse($0)?.period == .lifetime }
            #expect(lifetimes == ["org.example.ExampleUtil.suite.ultimate.lifetime"], "\(family)")
        }
        #expect(StoreKitSuiteSource.productIDs(bundleID: "org.example.ExampleUtil", family: .excluded).isEmpty)
    }
    #endif

    @Test func theCopyCarriesNoPriceAndNoSubscriptionPitch() {
        let note = SuiteCopy.lifetimeNote
        #expect(!note.contains("$") && note.rangeOfCharacter(from: .decimalDigits) == nil, "prices come from the store, never from this package")
        #expect(note.localizedCaseInsensitiveContains("no subscription"))
        #expect(note.localizedCaseInsensitiveContains("offer code"))
    }

    #if os(macOS)
    @Test @MainActor func theRedeemSheetIsOfferedOnThisMac() {
        #expect(SuiteOfferCode.isSupported)
    }
    #endif
}
