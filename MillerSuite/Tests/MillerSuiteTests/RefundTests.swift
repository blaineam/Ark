import Testing
import Foundation
@testable import MillerSuite

/// A refunded subscription: the app that sold it publishes Apple's signed word for it, and the other apps and devices stop
/// honouring their copy of that one period. Nothing else may ever take a purchase away.
@Suite struct RefundTests {
    let s = Signer()
    static let utility = "org.example.ExampleUtil", otherUtility = "org.example.Blip"

    struct Own: SuiteOwnSource {
        var pairs: [SuiteJWSPair] = []
        var proofs: [String] = []
        func currentTransactions() async -> [SuiteJWSPair] { pairs }
        func revokedTransactions() async -> [String] { proofs }
    }
    /// One paid period of the same subscription.
    func period(_ id: String, ends: Double = 300, signed: Double, revoked: Double? = nil, original: String = "1000",
                env: String = "Production") -> String {
        s.transaction(tier: "ultimate", original: original, expires: t0 + ends * day, revoked: revoked.map { t0 + $0 * day }, env: env,
                      id: id, signed: t0 + signed * day)
    }
    func copy(_ transaction: String) throws -> SuiteEntitlement {
        try s.verifier().verify(transactionJWS: transaction, renewalJWS: nil, at: t0)
    }
    func access(_ stores: [any SuiteEntitlementStore], own: Own? = nil, envs: Set<SuiteEnvironment> = [.production]) -> SuiteAccess {
        SuiteAccess(verifier: s.verifier(envs: envs), stores: stores, own: own, catalog: testCatalog, clock: { t0 })
    }

    @Test func aRefundedSubscriptionIsClearedEverywhere() async throws {
        let held = try copy(period("1", signed: -30))
        let shared = InMemoryEntitlementStore(name: "shared", value: held)
        try await shared.save(held, family: .utility)
        try await shared.save(held, family: .game)
        let seller = access([shared], own: Own(proofs: [period("1", signed: -1, revoked: -2)]))
        #expect(await seller.refresh() == nil)
        #expect(try await shared.load() == nil)
        // Another device still holds its own copy; the shared refund removes it there too, and is kept there.
        let device = InMemoryEntitlementStore(name: "device", value: held)
        let other = access([device, shared])
        #expect(await other.refresh() == nil)
        #expect(await !other.covers(bundleID: Self.otherUtility))
        for store in [shared, device] {
            #expect(try await store.load() == nil)
            #expect(try await store.load(family: .utility) == nil)
            #expect(try await store.load(family: .game) == nil)
            #expect(try await store.loadRevocations().count == 1)
        }
    }

    /// The renewals share one original transaction id, so only the refunded period may go.
    @Test func anotherPeriodOfTheSameSubscriptionStays() async throws {
        let shared = InMemoryEntitlementStore(value: try copy(period("2", signed: -1)))
        try await shared.saveRevocations([period("1", ends: -5, signed: 0, revoked: 0)])
        #expect(await access([shared]).refresh() != nil)
        #expect(try await shared.load() != nil)
    }
    @Test func buyingAgainAfterARefundCounts() async throws {
        let shared = InMemoryEntitlementStore()
        let refund = period("1", signed: -1, revoked: -2)
        let seller = access([shared], own: Own(pairs: [SuiteJWSPair(transaction: period("2", signed: 0), renewal: nil)], proofs: [refund]))
        #expect(await seller.refresh() != nil)
        let other = access([shared])
        await other.refresh()
        #expect(await other.covers(bundleID: Self.otherUtility))
    }
    @Test func aReversedRefundCountsAgain() async throws {
        let shared = InMemoryEntitlementStore()
        try await shared.saveRevocations([period("1", signed: -10, revoked: -11)])
        let seller = access([shared], own: Own(pairs: [SuiteJWSPair(transaction: period("1", signed: -1), renewal: nil)]))
        #expect(await seller.refresh() != nil)
        #expect(try await shared.load() != nil)
    }

    /// Offline, a slow StoreKit, a store that cannot be read: no word from Apple is not a refund.
    @Test func noAnswerChangesNothing() async throws {
        struct Unreadable: SuiteEntitlementStore {
            let name = "unreadable"
            func load() async throws -> SuiteEntitlement? { throw SuiteError.store("down") }
            func save(_ entitlement: SuiteEntitlement) async throws { throw SuiteError.store("down") }
            func clear() async throws { Issue.record("nothing may be cleared") }
            func loadRevocations() async throws -> [String] { throw SuiteError.store("down") }
            func saveRevocations(_ transactions: [String]) async throws { Issue.record("nothing to save") }
        }
        let held = try copy(period("1", signed: -30))
        let shared = InMemoryEntitlementStore(value: held)
        for own in [nil, Own()] {
            let app = access([Unreadable(), shared], own: own)
            #expect(await app.refresh() == held)
            #expect(await app.covers(bundleID: Self.otherUtility))
        }
        #expect(try await shared.load() == held)
        #expect(try await shared.loadRevocations().isEmpty)
    }
    @Test(arguments: ["unsigned", "notRevoked", "noTransactionID", "otherPurchase", "sandbox", "junk"])
    func onlyApplesWordAboutThisPurchaseCounts(kind: String) async throws {
        let held = try copy(period("1", signed: -30))
        let proof = switch kind {
        case "unsigned": Signer().transaction(tier: "ultimate", expires: t0 + 300 * day, revoked: t0, id: "1", signed: t0)
        case "notRevoked": period("1", signed: 0)
        case "noTransactionID": s.transaction(tier: "ultimate", expires: t0 + 300 * day, revoked: t0, signed: t0)
        case "otherPurchase": period("9", signed: 0, revoked: 0)
        case "sandbox": period("1", signed: 0, revoked: 0, env: "Sandbox")
        default: "junk"
        }
        let shared = InMemoryEntitlementStore(value: held)
        #expect(await access([shared], own: Own(proofs: [proof]), envs: [.production, .sandbox]).refresh() == held)
        #expect(try await shared.load() == held)
    }

    /// Apple signs the same refund again now and then; the record does not grow with it.
    @Test func oneProofIsKeptPerPurchase() async throws {
        let shared = InMemoryEntitlementStore()
        let first = period("1", signed: -3, revoked: -4), again = period("1", signed: -1, revoked: -4), other = period("2", signed: -2, revoked: -2)
        for proofs in [[first], [again, other], [first], []] {
            await access([shared], own: Own(proofs: proofs)).refresh()
        }
        #expect(try await Set(shared.loadRevocations()) == [again, other])
    }
    /// A copy that arrives after the refund, signed before it, is refused in the selling app as well.
    @Test func anOldCopyFromTheAppsOwnListIsRefused() async throws {
        let shared = InMemoryEntitlementStore()
        try await shared.saveRevocations([period("1", signed: -1, revoked: -2)])
        let app = access([shared], own: Own(pairs: [SuiteJWSPair(transaction: period("1", signed: -30), renewal: nil)]))
        #expect(await app.refresh() == nil)
        #expect(await app.lastErrors.contains { $0.contains("revoked") })
    }
    @Test func everyProductTheAppSellsIsAskedAbout() {
        let ids = StoreKitSuiteSource.allProductIDs(bundleID: Self.utility)
        #expect(ids.count == 7 && Set(ids).count == 7)
        #expect(ids.allSatisfy { SuiteProductID.parse($0)?.belongs(to: Self.utility) == true })
        for family: AppFamily in [.utility, .game] {
            #expect(Set(StoreKitSuiteSource.productIDs(bundleID: Self.utility, family: family)).isSubset(of: ids))
        }
    }
}
