import Testing
import Foundation
@testable import MillerSuite

private func offer(_ id: String, _ price: Decimal = 1, _ term: SuiteShowcaseOffer.Term = .once, owned: Bool = false, bundle: SuiteTier? = nil, name: String? = nil) -> SuiteShowcaseOffer {
    SuiteShowcaseOffer(id: id, name: name ?? id, displayPrice: "P\(price)", price: price, term: term, owned: owned, bundle: bundle)
}

/// Owner, 2026-12-30: "don't show the same app icon twice in the same plan artwork".
@Suite("No app icon twice in one picture")
struct IconLayoutTests {
    /// The bundles as an app builds them: the other apps, with its own icon added on top, and that app sometimes listed again.
    static let bundles: [[String]] = {
        let utilities = (1...18).map { "org.example.Util\($0)" }, games = (1...9).map { "org.example.Game\($0)" }
        let own = "org.example.Util4"
        return [
            [own] + utilities,                                  // Miller Suite
            [own] + games,                                      // Player Won, in an app sold in both
            [own] + utilities + games + ["org.example.util4"],  // Ultimate, with a careless repeat
            ["org.example.Game2"] + games, ["org.example.Solo"],
        ]
    }()

    @Test(arguments: bundles) func eachIconIsUsedOnce(ids: [String]) {
        let kept = SuiteIconLayout.unique(ids).map { ids[$0].lowercased() }
        #expect(Set(kept).count == kept.count)
        #expect(Set(kept) == Set(ids.map { $0.lowercased() }), "no app is lost")
        #expect(kept.first == ids[0].lowercased(), "this app's own icon comes first, which is the middle of the picture")
        for (w, h, side) in [(171.0, 128.0, 34.0), (92, 60, 24), (350, 128, 34), (118, 84, 30), (40, 40, 34)] {
            let plan = SuiteIconLayout.slots(count: kept.count, width: w, height: h, minSide: side)
            #expect(plan.centers.count <= kept.count, "more places than icons would need a repeat")
            #expect(!plan.centers.isEmpty)
            #expect(plan.side >= side)
        }
    }

    @Test func noPlaceIsLeftEmptyAndTheFirstIsInTheMiddle() {
        let plan = SuiteIconLayout.slots(count: 12, width: 171, height: 128, minSide: 34)
        #expect(abs(plan.centers[0].x - 85.5) < 0.01 && abs(plan.centers[0].y - 64) < 0.01)
        // The next size down would not have fitted, so the picture is as full as the icons allow.
        #expect(plan.centers.count >= 6)
    }

    @Test func nothingToShowIsNotALoop() {
        #expect(SuiteIconLayout.slots(count: 0, width: 100, height: 100, minSide: 30).centers.isEmpty)
        #expect(SuiteIconLayout.slots(count: 5, width: 0, height: 100, minSide: 30).centers.isEmpty)
    }

    #if canImport(SwiftUI) && !os(watchOS)
    @Test @MainActor func theWallDropsARepeatedIcon() {
        let icon = SuiteAppIcon(id: "org.example.A", image: .init(systemName: "star"))
        let wall = SuiteIconWall(own: icon, others: [icon, SuiteAppIcon(id: "org.example.B", image: .init(systemName: "star")), icon], colors: [.blue])
        #expect(wall.iconIDs == ["org.example.A", "org.example.B"])
    }
    #endif
}

@Suite("What the buy panel offers")
struct ShowcaseSelectionTests {
    private let offers = [offer("endless", 5), offer("all", 15), offer("sky", 2), offer("trail", 2),
                          offer("won.m", 5, .monthly(trialDays: nil), bundle: .playerWon), offer("won.y", 40, .yearly(trialDays: 7), bundle: .playerWon),
                          offer("ult.l", 500, .once, bundle: .ultimate)]
    private func settled(_ offers: [SuiteShowcaseOffer], focus: String? = nil) -> SuiteShowcaseSelection {
        var s = SuiteShowcaseSelection(); s.settle(offers: offers, featured: ["endless", "all"], preselected: "all", focus: focus); return s
    }
    private func ids(_ s: SuiteShowcaseSelection, _ offers: [SuiteShowcaseOffer]) -> [String] { s.tiles(offers: offers, featured: ["endless", "all"], preselected: "all").map(\.id) }

    @Test func theAppsOwnPurchasesComeFirstAndABundleIsNeverPreselected() {
        let s = settled(offers)
        #expect(s.selected == "all" && s.bundle == nil)
        #expect(ids(s, offers) == ["endless", "all"])
    }

    @Test func aLockedFeatureOpensOnItsOwnOffer() {
        let s = settled(offers, focus: "trail")
        #expect(s.selected == "trail")
        #expect(ids(s, offers) == ["trail", "endless", "all"])
    }

    /// The panel lights the selected tile and shows its siblings only when the bundle is open too.
    @Test func openedOnABundlesPlanTheWholeBundleIsShown() {
        for (focus, tier, plans) in [("won.m", SuiteTier.playerWon, ["won.m", "won.y"]), ("ult.l", .ultimate, ["ult.l"])] {
            var s = settled(offers, focus: focus)
            #expect(s.selected == focus && s.bundle == tier)
            #expect(ids(s, offers) == plans && ids(s, offers).contains(focus))
            s.leaveBundle(offers: offers, featured: ["endless", "all"], preselected: "all")
            #expect(s.bundle == nil && s.selected == "all")
        }
        let bought = offers.map { o in var o = o; if o.id == "won.y" { o.owned = true }; return o }
        #expect(settled(bought, focus: "won.y").selected == "all", "a plan that is already theirs is not opened")
    }

    /// The screen settles again whenever the offers change, so a plan it was opened on must survive that.
    @Test func openedOnAPlanStaysThereWhenTheOffersUpdate() {
        for focus in ["won.m", "ult.l"] {
            var s = settled(offers, focus: focus)
            s.settle(offers: offers, featured: ["endless", "all"], preselected: "all", focus: focus)
            #expect(s.selected == focus && s.bundle != nil)
        }
    }

    @Test func aPickedPackJoinsThePanelWithoutPushingOutTheRecommendedOne() {
        let four = offers + [offer("room", 4)]
        var s = SuiteShowcaseSelection(); s.settle(offers: four, featured: ["all", "endless", "room"], preselected: "all", focus: nil)
        s.pick("sky", offers: four)
        #expect(s.tiles(offers: four, featured: ["all", "endless", "room"], preselected: "all").map(\.id) == ["sky", "all", "endless"])
    }

    @Test func aBundleShowsItsPlansWithYearlySelectedAndBackReturns() {
        var s = settled(offers)
        s.show(bundle: .playerWon, offers: offers)
        #expect(s.selected == "won.y" && ids(s, offers) == ["won.m", "won.y"])
        s.leaveBundle(offers: offers, featured: ["endless", "all"], preselected: "all")
        #expect(s.bundle == nil && s.selected == "all")
        s.show(bundle: .suite, offers: offers)
        #expect(s.bundle == nil, "a bundle the App Store did not return cannot be opened")
    }

    @Test func aReloadKeepsTheChoice() {
        var s = settled(offers)
        s.pick("sky", offers: offers)
        s.settle(offers: offers, featured: ["endless", "all"], preselected: "all", focus: nil)
        #expect(s.selected == "sky")
    }

    @Test func nothingOwnedIsForSale() {
        let mine = [offer("endless", 5, owned: true), offer("all", 15), offer("sky", 2, owned: true)]
        var s = settled(mine, focus: "sky")
        #expect(s.selected == "all" && ids(s, mine) == ["all"])
        s.pick("sky", offers: mine)
        #expect(s.selected == "all")
        let everything = mine.map { o in var o = o; o.owned = true; return o }
        #expect(settled(everything).selected == nil && ids(settled(everything), everything).isEmpty)
    }

    @Test func aFeaturedProductTheStoreDidNotReturnIsLeftOut() {
        #expect(ids(settled([offer("endless", 5)]), [offer("endless", 5)]) == ["endless"])
        #expect(settled([]).selected == nil)
    }

    @Test func anAppWithOnlyBundlesStillSellsThem() {
        let only = offers.filter { $0.bundle != nil }
        #expect(settled(only).bundle != nil && settled(only).selected == "won.y")
    }
}

@Suite("What the showcase says")
struct ShowcaseCopyTests {
    @Test func aSubscriptionAlwaysCarriesTheRenewalTerms() {
        for term in [SuiteShowcaseOffer.Term.monthly(trialDays: nil), .yearly(trialDays: nil), .yearly(trialDays: 7)] {
            var o = offer("x", 10, term); o.terms = "Something shorter"
            let line = SuiteShowcaseCopy.terms(o)
            #expect(line.contains("P10") && line.contains("Renews automatically") && line.contains("Apple Account settings"), "an app cannot replace these")
        }
        #expect(SuiteShowcaseCopy.terms(offer("x")).contains("no subscription"))
    }

    @Test func theButtonNamesWhatIsBoughtAndForHowMuch() {
        #expect(SuiteShowcaseCopy.button(offer("x", 15, name: "Everything")) == "Get Everything for P15")
        #expect(SuiteShowcaseCopy.button(offer("x", 15, .yearly(trialDays: nil), name: "Yearly")) == "Continue with Yearly, P15")
        #expect(SuiteShowcaseCopy.button(offer("x", 15, .yearly(trialDays: 7), name: "Yearly")).contains("7 days free"))
    }

    @Test func savingsComeFromTheSamePlansMonthlyPriceOnly() {
        let own = [offer("m", 3, .monthly(trialDays: nil)), offer("y", 24, .yearly(trialDays: nil))]
        let other = offer("b", 100, .monthly(trialDays: nil), bundle: .suite)
        #expect(SuiteShowcaseCopy.detail(own[1], among: [other] + own) == "Save 33%")
        #expect(!SuiteShowcaseCopy.detail(own[1], among: [other, own[1]]).contains("Save"))
    }

    /// Invented prices. The line is worked out from the App Store's, and left out whenever it could not be true.
    @Test func savingsAreRoundedDownNeverUp() {
        #expect(SuiteShowcaseCopy.percentLess(15, than: 24) == 37, "37.5")
        #expect(SuiteShowcaseCopy.percentLess(1, than: 3) == 66)
        #expect(SuiteShowcaseCopy.percentLess(50, than: 100) == 50, "an exact half stays a half")
        #expect(SuiteShowcaseCopy.percentLess(Decimal(string: "99.5")!, than: 100) == nil)
        #expect(SuiteShowcaseCopy.percentLess(24, than: 24) == nil && SuiteShowcaseCopy.percentLess(30, than: 24) == nil && SuiteShowcaseCopy.percentLess(0, than: 24) == nil)
    }

    @Test func ultimateSaysWhatItSavesOnlyWhenBothSmallerPlansAreSoldHere() {
        let year = SuiteShowcaseOffer.Term.yearly(trialDays: nil)
        let games = offer("g", 100, year, bundle: .playerWon), utilities = offer("u", 80, year, bundle: .suite), all = offer("a", 150, year, bundle: .ultimate)
        #expect(SuiteShowcaseCopy.savedTogether([games, utilities, all]) == 16, "rounded down, never up")
        #expect(SuiteShowcaseCopy.savedTogether([utilities, all]) == nil)
        #expect(SuiteShowcaseCopy.savedTogether([games, utilities]) == nil)
        #expect(SuiteShowcaseCopy.savedTogether([games, utilities, offer("a", 180, year, bundle: .ultimate)]) == nil, "the same price is no saving")
        #expect(SuiteShowcaseCopy.savedTogether([offer("g", 100, year, owned: true, bundle: .playerWon), utilities, all]) == nil)
        #expect(SuiteShowcaseCopy.savedTogether([offer("g", 9, .monthly(trialDays: nil), bundle: .playerWon), utilities, all]) == nil)
        #expect(SuiteShowcaseCopy.text("apart", "One", "Two", 16).contains("16%"))
    }

    @Test func everyLineIsInEveryLanguage() throws {
        for loc in ["en", "de", "es", "fr", "it", "ja", "ko", "pt-BR", "zh-Hans"] {
            let path = try #require(Bundle.module.path(forResource: loc, ofType: "lproj"), "missing \(loc).lproj")
            let table = try #require(NSDictionary(contentsOfFile: path + "/Localizable.strings") as? [String: String])
            for (key, english) in SuiteShowcaseCopy.keys {
                let value = try #require(table["suite.showcase.\(key)"], "\(loc) lacks \(key)")
                for mark in ["%1$@", "%2$@", "%3$lld", "%lld", "%@"] { #expect(english.contains(mark) == value.contains(mark), "\(loc) \(key): \(mark)") }
            }
        }
    }

    @Test func noPriceAndNoPressureInTheWords() {
        for (key, text) in SuiteShowcaseCopy.keys {
            #expect(!text.contains("$0") && !text.contains("€"), "\(key)")
            for word in ["hurry", "last chance", "limited", "only today", "don't miss"] { #expect(!text.localizedCaseInsensitiveContains(word), "\(key)") }
        }
    }
}
