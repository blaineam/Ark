import Testing
import Foundation
@testable import MillerSuite

@Suite struct DiscoveryTests {
    private func policy(wins: Int = 3, store: SuiteNudgeStore = SuiteMemoryNudgeStore(), app: String = "org.example.App") -> SuiteNudgePolicy {
        SuiteNudgePolicy(appID: app, winsRequired: wins, store: store)
    }

    @Test func neverShowsBeforeEnoughWins() {
        let p = policy()
        #expect(!p.shouldShow(unlocked: false))          // fresh launch: nothing
        p.recordWin(); p.recordWin()
        #expect(!p.shouldShow(unlocked: false))
        p.recordWin()
        #expect(p.shouldShow(unlocked: false))
    }

    @Test func neverShowsToSomeoneWhoAlreadyHasThePaidFeatures() {
        let p = policy(wins: 1)
        p.recordWin()
        #expect(!p.shouldShow(unlocked: true))
        #expect(p.shouldShow(unlocked: false))
    }

    @Test func closingEndsItForGood() {
        let store = SuiteMemoryNudgeStore()
        let p = policy(wins: 1, store: store)
        p.recordWin()
        #expect(p.shouldShow(unlocked: false))
        p.close()
        #expect(!p.shouldShow(unlocked: false))
        for _ in 0..<50 { p.recordWin() }                 // more wins never bring it back
        #expect(!p.shouldShow(unlocked: false))
        #expect(!policy(wins: 1, store: store).shouldShow(unlocked: false))   // nor a new launch reading the same store
    }

    @Test func eachAppKeepsItsOwnProgress() {
        let store = SuiteMemoryNudgeStore()
        let a = policy(wins: 1, store: store, app: "org.example.A"), b = policy(wins: 1, store: store, app: "org.example.B")
        a.recordWin(); a.close()
        b.recordWin()
        #expect(!a.shouldShow(unlocked: false))
        #expect(b.shouldShow(unlocked: false))
    }

    @Test func aRunningTotalOnlyRaisesTheCount() {
        let p = policy(wins: 3)
        p.recordTotal(2); #expect(!p.shouldShow(unlocked: false))
        p.recordTotal(3); #expect(p.shouldShow(unlocked: false))
        p.recordTotal(1); #expect(p.wins == 3)            // a delete never lowers it
        p.close(); p.recordTotal(9)
        #expect(!p.shouldShow(unlocked: false) && p.wins == 3)
    }

    @Test func winsRequiredIsAtLeastOne() {
        let p = policy(wins: 0)
        #expect(!p.shouldShow(unlocked: false))
        p.recordWin()
        #expect(p.shouldShow(unlocked: false))
    }

    @Test func defaultsStorePersists() {
        let suite = UserDefaults(suiteName: "SuiteDiscoveryTests.\(UUID().uuidString)")!
        let p = SuiteNudgePolicy(appID: "org.example.App", winsRequired: 1, store: SuiteDefaultsNudgeStore(defaults: suite))
        p.recordWin(); p.close()
        let again = SuiteNudgePolicy(appID: "org.example.App", winsRequired: 1, store: SuiteDefaultsNudgeStore(defaults: suite))
        #expect(again.isClosed && again.wins == 1)
    }

    @Test func wordingNamesTheAppAndPlanAndNeverPrices() {
        let line = SuiteDiscoveryCopy.nudge(appName: "Tom", planName: "Plus")
        #expect(line.contains("Tom") && line.contains("Plus"))
        for s in [line, SuiteDiscoveryCopy.settingsDetail(), SuiteDiscoveryCopy.learnMore(planName: "Plus"), SuiteDiscoveryCopy.lockedHint(planName: "Plus")] {
            #expect(!s.contains("$") && !s.contains("€") && !s.lowercased().contains("android"))
        }
    }
}
