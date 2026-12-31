import Testing
import Foundation
@testable import MillerSuite

/// Someone paying for Miller Suite and Player Won at once: each app uses the plan that covers it, whichever ends last.
@Suite struct PlanFamilyTests {
    let s = Signer()
    static let utility = "org.example.ExampleUtil", otherUtility = "org.example.Blip", game = "org.example.parlor"

    func pair(_ tier: String, bundle: String, days: Double, env: String = "Production") -> SuiteJWSPair {
        SuiteJWSPair(transaction: s.transaction(bundle: bundle, tier: tier, original: "\(tier)-\(bundle)",
                                                expires: t0.addingTimeInterval(days * day), env: env), renewal: nil)
    }
    var suite: SuiteJWSPair { pair("suite", bundle: Self.utility, days: 30) }
    var playerWon: SuiteJWSPair { pair("playerwon", bundle: Self.game, days: 300) }

    func access(own: [SuiteJWSPair] = [], _ stores: [SuiteEntitlementStore], envs: Set<SuiteEnvironment> = [.production]) -> SuiteAccess {
        SuiteAccess(verifier: s.verifier(envs: envs), stores: stores, own: StubOwn(pairs: own), catalog: testCatalog, clock: { t0 })
    }

    @Test func aLongerPlayerWonPlanDoesNotLockTheUtilityThatSoldTheSuitePlan() async {
        let shared = InMemoryEntitlementStore()
        await access(own: [playerWon], [shared]).refresh()
        let app = access(own: [suite], [shared])
        await app.refresh()
        #expect(await app.covers(bundleID: Self.utility))
        #expect(await app.covers(bundleID: Self.game))
    }

    @Test(arguments: [true, false]) func bothPlansReachTheOtherApps(suiteFirst: Bool) async {
        let shared = InMemoryEntitlementStore()
        let sellers = [access(own: [suite], [shared]), access(own: [playerWon], [shared])]
        for seller in suiteFirst ? sellers : sellers.reversed() { await seller.refresh() }
        let sibling = access([shared])
        await sibling.refresh()
        #expect(await sibling.covers(bundleID: Self.otherUtility))
        #expect(await sibling.covers(bundleID: Self.game))
    }
}
