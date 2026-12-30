import Testing
import Foundation
@testable import MillerSuite

private final class Clock: @unchecked Sendable {
    var now = Date(timeIntervalSince1970: 1_800_000_000)
    var reviewAt: Date?
    func pass(days: Double) { now += days * 86_400 }
}

@Suite struct OfferPolicyTests {
    private let clock = Clock()
    private let store = SuiteMemoryNudgeStore()
    private func policy(_ rules: SuiteOfferRules = .utility, app: String = "org.example.App") -> SuiteOfferPolicy {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return SuiteOfferPolicy(appID: app, rules: rules, store: store, calendar: calendar,
                                lastReviewRequest: { [clock] in clock.reviewAt }, now: { [clock] in clock.now })
    }
    /// `wins` a day for `days` days, ending on the last of them.
    private func use(_ p: SuiteOfferPolicy, days: Int, wins: Int) {
        for d in 0..<days { if d > 0 { clock.pass(days: 1) }; for _ in 0..<wins { p.recordWin() } }
    }

    @Test func theFirstFinishedResultEarnsTheFirstOffer() {
        for (rules, app) in [(SuiteOfferRules.utility, "org.example.Tool"), (SuiteOfferRules.game, "org.example.Game")] {
            let p = policy(rules, app: app)
            #expect(p.decision(.notPaid) == .notEnoughUse)          // opening the app earns nothing
            p.recordWin()
            #expect(p.decision(.notPaid) == .show)
            p.recordOffer(); p.recordWin()
            #expect(p.decision(.notPaid) == .seenRecently)          // once, not after every result
        }
    }

    @Test func aFirstResultNeverOffersToSomeoneWhoPaid() {
        let p = policy()
        p.recordWin()
        #expect(p.decision(.paid) == .alreadyPaid)
        #expect(p.decision(.unknown) == .ownershipUnknown)
    }

    @Test func someoneOfferedUnderTheOldRuleStartsNoNewRound() {
        let p = policy(.init(daysOfUse: 3, wins: 5))
        use(p, days: 3, wins: 5); p.recordOffer()
        let now = policy()
        now.recordWin()
        #expect(now.offers == 1 && now.decision(.notPaid) == .seenRecently)
    }

    @Test func anAppMayStillAskForAHabitFirst() {
        let p = policy(.init(daysOfUse: 3, wins: 5))
        use(p, days: 1, wins: 50)                                   // one busy day is not a habit
        #expect(p.decision(.notPaid) == .notEnoughUse)
    }

    @Test func daysAloneAreNotEnoughForAHabit() {
        let p = policy(.init(daysOfUse: 3, wins: 5))
        use(p, days: 4, wins: 1)
        #expect(p.daysOfUse == 4 && p.decision(.notPaid) == .notEnoughUse)
        p.recordWin()
        #expect(p.decision(.notPaid) == .show)
    }

    @Test func neverToSomeoneWhoPaidOrMightHave() {
        let p = policy()
        use(p, days: 10, wins: 10)
        #expect(p.decision(.paid) == .alreadyPaid)
        #expect(p.decision(.unknown) == .ownershipUnknown)
        #expect(p.decision(.notPaid) == .show)
    }

    @Test func threeOffersInAllFurtherApartEachTime() {
        let p = policy()
        use(p, days: 3, wins: 2)
        #expect(p.decision(.notPaid) == .show); p.recordOffer()
        #expect(p.decision(.notPaid) == .seenRecently)
        clock.pass(days: 31); #expect(p.decision(.notPaid) == .seenRecently)     // time alone does not bring it back
        use(p, days: 1, wins: 10); #expect(p.decision(.notPaid) == .show); p.recordOffer()
        clock.pass(days: 60); use(p, days: 1, wins: 10); #expect(p.decision(.notPaid) == .seenRecently)
        clock.pass(days: 31); #expect(p.decision(.notPaid) == .show); p.recordOffer()
        clock.pass(days: 4_000); use(p, days: 5, wins: 100)
        #expect(p.decision(.notPaid) == .offeredEnough)
    }

    @Test func lookingAtThePlansYourselfStartsTheWaitButUsesUpNoOffer() {
        let p = policy()
        use(p, days: 3, wins: 5)
        p.recordSeen()
        #expect(p.decision(.notPaid) == .seenRecently && p.offers == 0)
        clock.pass(days: 30); use(p, days: 1, wins: 10)
        #expect(p.decision(.notPaid) == .show)
    }

    @Test func neverNearAReviewRequestInEitherDirection() {
        let p = policy()
        use(p, days: 3, wins: 5)
        #expect(p.mayAskForReview)
        clock.reviewAt = clock.now
        #expect(p.decision(.notPaid) == .nearReview)
        clock.pass(days: 6.9); #expect(p.decision(.notPaid) == .nearReview)
        clock.pass(days: 0.2); #expect(p.decision(.notPaid) == .show)
        p.recordOffer()
        #expect(!p.mayAskForReview)
        clock.pass(days: 7); #expect(p.mayAskForReview)
    }

    @Test func aClockSetBackNeverBringsItEarlier() {
        let p = policy()
        use(p, days: 3, wins: 5); p.recordOffer()
        clock.pass(days: -400); use(p, days: 1, wins: 50)
        #expect(p.decision(.notPaid) == .seenRecently)
        #expect(!p.mayAskForReview)
    }

    @Test func progressSurvivesARelaunchAndStaysPerApp() {
        policy().recordWin()
        #expect(policy().decision(.notPaid) == .show)
        #expect(policy(app: "org.example.Other").decision(.notPaid) == .notEnoughUse)
    }

    @Test func readsTheDateEitherRatingManagerKeeps() {
        let defaults = UserDefaults(suiteName: "SuiteOfferTests.\(UUID().uuidString)")!
        #expect(SuiteReviewRecord.last(defaults) == nil)
        let early = Date(timeIntervalSince1970: 1_700_000_000), late = early + 86_400
        defaults.set(late, forKey: SuiteReviewRecord.keys[0]); #expect(SuiteReviewRecord.last(defaults) == late)
        defaults.set(early, forKey: SuiteReviewRecord.keys[1]); #expect(SuiteReviewRecord.last(defaults) == late)
    }

    @Test func gamesNeedMoreRoundsBeforeARepeat() {
        let p = policy(.game)
        p.recordWin(); p.recordOffer()
        clock.pass(days: 30); use(p, days: 1, wins: 19); #expect(p.decision(.notPaid) == .seenRecently)
        p.recordWin(); #expect(p.decision(.notPaid) == .show)
    }

    @Test func anAppThatNeverRepeatsOffersOnce() {
        let p = policy(.init(daysOfUse: 1, wins: 1, repeats: []))
        p.recordWin(); p.recordSeen(); #expect(p.decision(.notPaid) == .seenRecently)
        clock.pass(days: 30); #expect(p.decision(.notPaid) == .show); p.recordOffer()
        clock.pass(days: 400); #expect(p.decision(.notPaid) == .offeredEnough)
    }
}

@MainActor @Suite struct OfferCenterTests {
    @MainActor final class World { var owns = SuiteOwnership.notPaid; var busy = false; var sells = true; var asked = 0 }
    private let world = World()

    private func center(earned: Bool = true, settle: Duration = .zero) -> SuiteOfferCenter {
        let p = SuiteOfferPolicy(appID: "org.example.App", rules: .init(daysOfUse: 1, wins: earned ? 1 : 99), store: SuiteMemoryNudgeStore(),
                                 lastReviewRequest: { nil })
        let w = world
        return SuiteOfferCenter(policy: p, settle: settle, ownership: { w.asked += 1; return w.owns }, plansLoad: { w.sells }, isBusy: { w.busy })
    }

    @Test func offersAtACalmMomentAfterFinishedWork() async {
        let c = center()
        c.finishedSomething()
        #expect(!c.isPresented)                                     // finishing alone shows nothing
        await c.calmMoment()?.value
        #expect(c.isPresented && c.policy.offers == 1)
    }

    @Test func nothingAtLaunchHoweverMuchUseThereWasBefore() async {
        let c = center()
        c.policy.recordWin()                                        // earned in an earlier session
        #expect(c.calmMoment() == nil)
        #expect(!c.isPresented && world.asked == 0)
    }

    @Test func neverToSomeoneWhoPaidOrMightHave() async {
        for owns in [SuiteOwnership.paid, .unknown] {
            world.owns = owns
            let c = center(); c.finishedSomething()
            await c.calmMoment()?.value
            #expect(!c.isPresented && c.policy.offers == 0)
        }
    }

    @Test func neverOverWorkInProgress() async {
        world.busy = true
        let c = center(); c.finishedSomething()
        await c.calmMoment()?.value
        #expect(!c.isPresented && c.policy.offers == 0)
        world.busy = false                                          // the offer was not used up
        await c.calmMoment()?.value
        #expect(c.isPresented)
    }

    @Test func startingSomethingDropsAnOfferOnItsWay() async {
        let c = center(settle: .seconds(30)); c.finishedSomething()
        let offer = c.calmMoment()
        #expect(offer != nil)
        await Task.yield()
        c.startedSomething()
        await offer?.value
        #expect(!c.isPresented && c.policy.offers == 0)
    }

    @Test func neverAnEmptySheet() async {
        world.sells = false
        let c = center(); c.finishedSomething()
        await c.calmMoment()?.value
        #expect(!c.isPresented && c.policy.offers == 0)
    }

    @Test func closingItKeepsItClosed() async {
        let c = center(); c.finishedSomething()
        await c.calmMoment()?.value
        c.isPresented = false
        c.finishedSomething()
        #expect(c.calmMoment() == nil && !c.isPresented)
    }

    @Test func noReviewRequestWhileAnOfferIsUpOrRecent() async {
        let c = center(); c.finishedSomething()
        #expect(c.mayAskForReview)
        let offer = c.calmMoment()
        #expect(!c.mayAskForReview)
        await offer?.value
        #expect(!c.mayAskForReview)
        c.isPresented = false
        #expect(!c.mayAskForReview)
    }

    @Test func aTapOpensThePlansAtAnyTimeAndUsesUpNoOffer() {
        let c = center(earned: false)
        c.open()
        #expect(c.isPresented && c.policy.offers == 0)
        #expect(!c.mayAskForReview)
    }

    @Test func theWindowUsedLastShowsItAndKeepsIt() async {
        let c = center(), first = UUID(), second = UUID()
        c.claim(first); c.claim(second); c.finishedSomething()
        await c.calmMoment()?.value
        #expect(c.host == second)
        c.claim(first)
        #expect(c.host == second)
        c.isPresented = false; c.claim(first)
        #expect(c.host == first)
    }

    @Test func offForScreenshots() async {
        let c = center(); c.isEnabled = false
        c.finishedSomething()
        #expect(c.calmMoment() == nil && c.policy.wins == 0)
    }
}

@MainActor @Suite struct ReviewAskTests {
    private let clock = Clock()
    private let defaults = UserDefaults(suiteName: "SuiteReviewAskTests.\(UUID().uuidString)")!

    private func ask(_ version: String = "1.0", rules: SuiteReviewRules = .utility) -> SuiteReviewAsk {
        SuiteReviewAsk(rules: rules, defaults: defaults, version: version, now: { [clock] in clock.now })
    }
    /// Ten launches, three finished things and a week.
    private func earn() {
        for _ in 0..<10 { ask().recordLaunch() }
        for _ in 0..<3 { ask().recordSuccess() }
        clock.pass(days: 7)
    }
    private func center(_ review: SuiteReviewAsk?, owns: SuiteOwnership = .paid, busy: Bool = false,
                        rules: SuiteOfferRules = .utility) -> SuiteOfferCenter {
        let policy = SuiteOfferPolicy(appID: "org.example.App", rules: rules, store: SuiteMemoryNudgeStore(),
                                      lastReviewRequest: { nil }, now: { [clock] in clock.now })
        return SuiteOfferCenter(policy: policy, settle: .zero, review: review, ownership: { owns }, plansLoad: { true }, isBusy: { busy })
    }

    @Test func useEarnsItAndNothingElseDoes() {
        #expect(ask().decision == .notEnoughUse)
        for _ in 0..<10 { ask().recordLaunch() }
        clock.pass(days: 30)
        #expect(ask().decision == .notEnoughUse)                    // opened often, finished nothing
        for _ in 0..<3 { ask().recordSuccess() }
        #expect(ask().decision == .ask)
    }

    @Test func aLaunchCountsOnceHoweverManyWindowsOpen() {
        let one = ask()
        for _ in 0..<20 { one.recordLaunch(); one.recordSuccess() }
        clock.pass(days: 30)
        #expect(one.decision == .notEnoughUse)
    }

    @Test func oncePerVersionAndMonthsApart() {
        earn(); ask().recordAsk()
        #expect(ask().decision == .askedForThisVersion)
        clock.pass(days: 119); #expect(ask("1.1").decision == .askedRecently)
        clock.pass(days: 1); #expect(ask("1.1").decision == .ask)
        #expect(ask("1.0").decision == .askedForThisVersion)
    }

    @Test func theOfferSeesTheDateOfTheRequest() {
        earn(); ask().recordAsk()
        #expect(SuiteReviewRecord.last(defaults) == clock.now)
    }

    @Test func asksPeopleWhoPaidAndPeopleWhoDidNotAlike() async {
        earn()
        let paid = center(ask("2.0"))
        paid.finishedSomething()
        #expect(paid.reviewRequests == 0)                           // finishing alone asks nothing
        await paid.calmMoment()?.value
        #expect(paid.reviewRequests == 1 && !paid.isPresented)
        clock.pass(days: 120)
        let free = center(ask("3.0"), owns: .notPaid, rules: .init(wins: 99))
        free.finishedSomething()
        await free.calmMoment()?.value
        #expect(free.reviewRequests == 1 && !free.isPresented)
    }

    @Test func thePlansGoFirstAndTheRequestWaitsAWeek() async {
        earn()
        let c = center(ask(), owns: .notPaid)
        c.finishedSomething()
        await c.calmMoment()?.value
        #expect(c.isPresented && c.reviewRequests == 0)
        c.isPresented = false
        c.finishedSomething(); await c.calmMoment()?.value
        #expect(c.reviewRequests == 0)
        clock.pass(days: 7)
        await c.calmMoment()?.value
        #expect(c.reviewRequests == 1)
        await c.calmMoment()?.value
        #expect(c.reviewRequests == 1)
    }

    @Test func neverAtLaunchOverWorkOrInAScreenshot() async {
        earn()
        let launched = center(ask())
        #expect(launched.calmMoment() == nil)
        let busy = center(ask(), busy: true)
        busy.finishedSomething(); await busy.calmMoment()?.value
        #expect(busy.reviewRequests == 0 && ask().decision == .ask) // not used up
        let elsewhere = center(ask(), owns: .unknown)               // not from the App Store, or it cannot say
        elsewhere.finishedSomething(); await elsewhere.calmMoment()?.value
        #expect(elsewhere.reviewRequests == 0 && ask().decision == .ask)
        let shots = center(ask()); shots.isEnabled = false
        shots.finishedSomething()
        #expect(shots.calmMoment() == nil)
    }
}
