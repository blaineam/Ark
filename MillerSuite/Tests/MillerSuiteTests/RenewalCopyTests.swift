import Testing
import Foundation
@testable import MillerSuite

@Suite("Renewal disclosure near the subscribe button")
struct RenewalCopyTests {
    private let keys = ["trialYear", "trialMonth", "year", "month"]
    private let locales = ["en", "de", "es", "fr", "it", "ja", "ko", "pt-BR", "zh-Hans"]

    @Test func yearlyTrialStatesTrialPriceRenewalAndCancel() {
        let line = SuiteCopy.renewalLine(period: .year, trialDays: 7, price: "$79.99")
        #expect(line.contains("7-day free trial"))
        #expect(line.contains("$79.99"))
        #expect(line.contains("per year"))
        #expect(line.contains("Renews automatically"))
        #expect(line.contains("Apple Account settings"))
    }

    @Test func noTrialStillStatesPriceAndRenewal() {
        let year = SuiteCopy.renewalLine(period: .year, trialDays: nil, price: "€149.99")
        #expect(year.hasPrefix("€149.99 per year"))
        #expect(year.contains("Renews automatically"))
        let month = SuiteCopy.renewalLine(period: .month, trialDays: nil, price: "¥1,500")
        #expect(month.contains("¥1,500") && month.contains("per month"))
    }

    @Test func thePriceIsWhateverStoreKitSuppliedNeverHardCoded() {
        let a = SuiteCopy.renewalLine(period: .year, trialDays: 7, price: "X1")
        let b = SuiteCopy.renewalLine(period: .year, trialDays: 7, price: "X2")
        #expect(a != b && a.contains("X1") && b.contains("X2"))
    }

    private func table(_ loc: String) throws -> [String: String] {
        let path = try #require(Bundle.module.path(forResource: loc, ofType: "lproj"), "missing \(loc).lproj")
        return try #require(NSDictionary(contentsOfFile: path + "/Localizable.strings") as? [String: String], "no strings for \(loc)")
    }

    @Test func everyLocaleCarriesEveryLine() throws {
        for loc in locales {
            let t = try table(loc)
            for k in keys {
                let value = try #require(t["suite.renewal.\(k)"], "\(loc) lacks \(k)")
                #expect(!value.isEmpty)
                #expect(value.contains("%@"), "\(loc) \(k) must carry the price placeholder")
                if k.hasPrefix("trial") { #expect(value.contains("%lld"), "\(loc) \(k) must carry the trial length") }
            }
        }
    }

    @Test func translatedLinesAreNotTheEnglishText() throws {
        let en = try table("en")
        for loc in locales where loc != "en" {
            let t = try table(loc)
            for k in keys { #expect(t["suite.renewal.\(k)"] != en["suite.renewal.\(k)"], "\(loc) \(k) is untranslated") }
        }
    }
}

#if canImport(StoreKit) && canImport(SwiftUI)
import StoreKit
@Suite("Free trial length for the paywall")
struct TrialLengthTests {
    @Test func everyPeriodUnitIsRead() {
        #expect(SuitePaywallModel.trialDays(value: 3, unit: .day) == 3)
        #expect(SuitePaywallModel.trialDays(value: 1, unit: .week) == 7)
        #expect(SuitePaywallModel.trialDays(value: 2, unit: .week) == 14)
        #expect(SuitePaywallModel.trialDays(value: 1, unit: .month) == 30)   // used to be dropped, leaving the plan with no trial wording
        #expect(SuitePaywallModel.trialDays(value: 1, unit: .year) == 365)
    }
}
#endif
