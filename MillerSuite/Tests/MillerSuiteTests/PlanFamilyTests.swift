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

    @Test(arguments: [(AppFamily.utility, SuiteTier.suite), (.game, .playerWon)])
    func theReturnedPlanIsTheOneThatCoversTheApp(family: AppFamily, tier: SuiteTier) async {
        let a = SuiteAccess(verifier: s.verifier(), stores: [InMemoryEntitlementStore()], own: StubOwn(pairs: [suite, playerWon]),
                            catalog: testCatalog, family: family, clock: { t0 })
        #expect(await a.refresh()?.tier == tier)
        #expect(await a.current?.tier == tier)
    }

    /// Older copies of the apps read only the one record, so it keeps holding what it always held: the plan that ends last.
    @Test func theOneRecordOlderAppsReadIsUnchanged() async throws {
        let shared = InMemoryEntitlementStore()
        await access(own: [suite], [shared]).refresh()
        await access(own: [playerWon], [shared]).refresh()
        await access(own: [suite], [shared]).refresh()
        #expect(try await shared.load()?.tier == .playerWon)
        #expect(try await shared.load(family: .utility)?.tier == .suite)
        #expect(try await shared.load(family: .game)?.tier == .playerWon)
    }

    /// The plan an older app wrote to the one record is copied to its family before a longer plan replaces it there.
    @Test func aPlanWrittenByAnOlderAppSurvivesALongerOne() async throws {
        let written = try s.verifier().verify(transactionJWS: suite.transaction, renewalJWS: nil, at: t0)
        let shared = InMemoryEntitlementStore(value: written)
        await access(own: [playerWon], [shared]).refresh()
        #expect(try await shared.load()?.tier == .playerWon)
        #expect(try await shared.load(family: .utility) == written)
    }

    @Test func aPlanOfOneFamilyNeverCoversTheOther() async throws {
        let shared = InMemoryEntitlementStore()
        let a = access(own: [playerWon], [shared])
        await a.refresh()
        #expect(await !a.covers(bundleID: Self.utility))
        #expect(try await shared.load(family: .utility) == nil)
    }

    @Test func neonClubSurvivesALongerSuitePlan() async {
        let a = access(own: [pair("suite", bundle: Self.utility, days: 300), pair("playerwon", bundle: Self.game, days: 30)],
                       [InMemoryEntitlementStore()])
        await a.refresh()
        #expect(await a.grants(.neonClub))
        #expect(await a.covers(bundleID: Self.game))
    }

    @Test func aTestPurchaseNeverReplacesARealFamilyRecord() async throws {
        let shared = InMemoryEntitlementStore()
        await access(own: [suite], [shared]).refresh()
        await access(own: [pair("suite", bundle: Self.utility, days: 900, env: "Sandbox")], [shared],
                     envs: [.production, .sandbox]).refresh()
        #expect(try await shared.load(family: .utility)?.environment == .production)
    }

    @Test func aRefundedLifetimeLeavesTheFamilyRecordsToo() async throws {
        func signed(_ at: Date, revoked: Date? = nil) -> String {
            var payload: [String: Any] = ["bundleId": Self.utility, "productId": "\(Self.utility).suite.ultimate.lifetime",
                                          "originalTransactionId": "life", "environment": "Production",
                                          "signedDate": at.timeIntervalSince1970 * 1000]
            if let revoked { payload["revocationDate"] = revoked.timeIntervalSince1970 * 1000 }
            return s.jws(payload)
        }
        struct Refunded: SuiteOwnSource {
            var proof: String
            func currentTransactions() async -> [SuiteJWSPair] { [] }
            func revokedTransactions() async -> [String] { [proof] }
        }
        let shared = InMemoryEntitlementStore()
        await access(own: [SuiteJWSPair(transaction: signed(t0.addingTimeInterval(-2 * day)), renewal: nil)], [shared]).refresh()
        #expect(try await shared.load(family: .game)?.isLifetime == true)
        let a = SuiteAccess(verifier: s.verifier(), stores: [shared], own: Refunded(proof: signed(t0, revoked: t0.addingTimeInterval(-day))),
                            catalog: testCatalog, clock: { t0 })
        await a.refresh()
        #expect(await !a.covers(bundleID: Self.utility))
        #expect(try await shared.load() == nil)
        #expect(try await shared.load(family: .utility) == nil)
        #expect(try await shared.load(family: .game) == nil)
    }

    /// The whole path with several places to keep a plan: each holds a different one, as after buying on two devices.
    @Test func plansKeptInDifferentPlacesAllReachEveryPlace() async throws {
        let one = try s.verifier().verify(transactionJWS: suite.transaction, renewalJWS: nil, at: t0)
        let other = try s.verifier().verify(transactionJWS: playerWon.transaction, renewalJWS: nil, at: t0)
        let first = InMemoryEntitlementStore(name: "first", value: one), second = InMemoryEntitlementStore(name: "second", value: other)
        let a = access([first, second])
        await a.refresh()
        for id in [Self.utility, Self.otherUtility, Self.game] { #expect(await a.covers(bundleID: id)) }
        #expect(await a.grants(.neonClub))
        for store in [first, second] {
            let alone = access([store])
            await alone.refresh()
            #expect(await alone.covers(bundleID: Self.utility))
            #expect(await alone.covers(bundleID: Self.game))
        }
    }
}
