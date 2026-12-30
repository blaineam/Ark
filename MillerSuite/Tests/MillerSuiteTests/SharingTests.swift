import Testing
import Foundation
@testable import MillerSuite

@Suite struct SharingPlanTests {
    let ids = SuiteSharing.Identifiers(base: "org.example.shared")!
    let new = "TEAM123456.org.example.shared", old = "TEAM123456.org.example.shared.entitlement"

    func plan(groups: [String]?, containers: [String]? = ["iCloud.org.example.shared"], services: [String]? = ["CloudKit"],
              team: String? = nil, declared: Bool? = nil, cloud: Bool = true, simulator: Bool = false) -> SuiteSharing.Plan {
        SuiteSharing.plan(identifiers: ids, entitlement: { key in
            let value: [String]? = switch key {
            case "keychain-access-groups": groups
            case "com.apple.developer.icloud-services": services
            default: containers
            }
            return value.map { .strings($0) } ?? .absent
        }, teamPrefix: { team }, declaredCloud: declared, cloudRequested: cloud, isSimulator: simulator)
    }

    @Test func aFullyEntitledBuildReadsAndWritesAllThree() {
        let p = plan(groups: ["TEAM123456.org.example.app", new, old])
        #expect(p.keychains == [.init(name: "keychain", accessGroup: new, service: "org.example.shared.entitlement"),
                                .init(name: "keychain-legacy", accessGroup: old, service: "suite")])
        #expect(p.cloud)
        #expect(p.problems.isEmpty)
    }
    @Test func aMissingGroupIsLeftOutAndNamed() {
        let p = plan(groups: [old])
        #expect(p.keychains.map(\.name) == ["keychain-legacy"])
        #expect(p.problems.count == 1)
    }
    @Test func noCloudKitWithoutTheEntitlement() {
        #expect(!plan(groups: [new, old], containers: nil).cloud)
        #expect(!plan(groups: [new, old], containers: ["iCloud.org.example.other"]).cloud)
        #expect(!plan(groups: [new, old], services: nil).cloud)
        #expect(!plan(groups: [new, old], cloud: false).cloud)
        #expect(plan(groups: [new, old], cloud: false).problems.isEmpty)
    }
    @Test func aSimulatorNeverUsesCloudKitAndProbesForTheTeam() {
        let p = plan(groups: nil, team: "TEAM123456", simulator: true)
        #expect(!p.cloud)
        #expect(p.keychains.map(\.accessGroup) == [new, old])
    }
    @Test func anUnsignedBuildSharesNothing() {
        let p = plan(groups: nil, containers: nil)
        #expect(p.keychains.isEmpty)
        #expect(!p.cloud)
        #expect(p.problems.count == 3)
    }
    @Test func everythingDerivesFromTheOneIdentifier() {
        #expect(ids.keychainGroup == "org.example.shared")
        #expect(ids.keychainService == "org.example.shared.entitlement")
        #expect(ids.legacyKeychainGroup == "org.example.shared.entitlement")
        #expect(ids.legacyKeychainService == "suite")
        #expect(ids.cloudContainer == "iCloud.org.example.shared")
        for bad: Any? in [nil, "", "  ", "$(SUITE_ID)", 7] { #expect(SuiteSharing.Identifiers(base: bad) == nil) }
    }
    /// The test host's Info.plist has no identifier: nothing may trap, and it has to say so.
    @Test func aMissingIdentifierSharesNothingAndSaysSo() async {
        #expect(SuiteSharing.cloudContainer.isEmpty && SuiteSharing.keychainGroup.isEmpty)
        #expect(SuiteSharing.configurationProblems().contains { $0.contains(SuiteSharing.identifierInfoKey) })
        let access = SuiteAccess(verifier: Signer().verifier(), stores: SuiteSharing.stores(), catalog: testCatalog, clock: { t0 })
        #expect(await access.refresh() == nil)
        let errors = await access.lastErrors
        for name in ["keychain:", "keychain-legacy:", "cloudkit:"] {
            #expect(errors.contains { $0.hasPrefix(name) && $0.contains(SuiteSharing.identifierInfoKey) })
        }
    }
    @Test func theTestHostGetsNoCloudStore() {
        #expect(!SuiteSharing.stores().contains { $0 is CloudKitEntitlementStore })
    }
    @Test func whereEntitlementsCannotBeReadTheFlagDecides() {
        let on = plan(groups: nil, team: "TEAM123456", declared: true)
        #expect(on.cloud && on.problems.isEmpty)
        let off = plan(groups: nil, team: "TEAM123456", declared: false)
        #expect(!off.cloud)
        #expect(off.missing.map(\.store) == ["cloudkit"])
        #expect(SuiteSharing.flag(true) && SuiteSharing.flag("YES"))
        #expect(!SuiteSharing.flag(nil) && !SuiteSharing.flag("NO"))
    }
    @Test func aMissingStoreShowsUpInARefresh() async {
        let access = SuiteAccess(verifier: Signer().verifier(), stores: SuiteSharing.stores(for: plan(groups: nil, containers: nil)),
                                 catalog: testCatalog, clock: { t0 })
        await access.refresh()
        let errors = await access.lastErrors
        for name in ["keychain:", "keychain-legacy:", "cloudkit:"] {
            #expect(errors.contains { $0.hasPrefix(name) })
        }
    }
}

@Suite struct SharingAccessTests {
    let s = Signer()

    func stored(env: String, bundle: String = "org.example.ExampleUtil", expires: Date) throws -> SuiteEntitlement {
        try s.verifier(bundles: [bundle], envs: [.production, .sandbox])
            .verify(transactionJWS: s.transaction(bundle: bundle, expires: expires, env: env), renewalJWS: nil, at: t0)
    }
    func access(_ stores: [any SuiteEntitlementStore], own: [String] = [], followsInstall: Bool = false,
                install: SuiteEnvironment? = nil) async -> SuiteAccess {
        var verifier = s.verifier()
        verifier.followsInstall = followsInstall
        let access = SuiteAccess(verifier: verifier, stores: stores,
                                 own: StubOwn(pairs: own.map { SuiteJWSPair(transaction: $0, renewal: nil) }),
                                 catalog: testCatalog, clock: { t0 })
        await access.setInstallLookup { install }
        return access
    }

    @Test func anEarlierPurchaseIsCopiedToTheNewPlaceAndBack() async throws {
        let e = try stored(env: "Production", expires: t0 + 30 * day)
        let new = InMemoryEntitlementStore(name: "keychain"), old = InMemoryEntitlementStore(name: "keychain-legacy", value: e)
        #expect(await access([new, old]).refresh() == e)
        #expect(await new.held() == e)
        let again = InMemoryEntitlementStore(name: "keychain-legacy")
        await access([new, again]).refresh()
        #expect(await again.held() == e)
    }
    @Test func aSandboxInstallAcceptsASandboxPurchase() async {
        let tx = s.transaction(expires: t0 + day, env: "Sandbox")
        #expect(await access([], own: [tx], followsInstall: true, install: .sandbox).refresh() != nil)
        #expect(await access([], own: [tx], followsInstall: true, install: .production).refresh() == nil)
        #expect(await access([], own: [tx], followsInstall: true).refresh() == nil)
        // A verifier given an explicit list keeps to it.
        #expect(await access([], own: [tx], install: .sandbox).refresh() == nil)
    }
    @Test func aTestPurchaseNeverReplacesARealOne() async throws {
        let real = try stored(env: "Production", expires: t0 + 30 * day)
        let test = s.transaction(original: "2", expires: t0 + 60 * day, env: "Sandbox")
        // As on a TestFlight install of an app that accepts only sandbox records.
        let store = InMemoryEntitlementStore(value: real)
        let a = SuiteAccess(verifier: s.verifier(envs: [.sandbox]), stores: [store],
                            own: StubOwn(pairs: [.init(transaction: test, renewal: nil)]), catalog: testCatalog, clock: { t0 })
        #expect(await a.refresh() != nil)
        #expect(await store.held() == real)
    }
    @Test func aLongerTestPurchaseNeverReplacesAVerifiedRealOne() async throws {
        let real = try stored(env: "Production", expires: t0 + 30 * day)
        let test = s.transaction(original: "2", expires: t0 + 60 * day, env: "Sandbox")
        // As on TestFlight and in debug builds, which accept both.
        let holding = InMemoryEntitlementStore(value: real), empty = InMemoryEntitlementStore()
        let a = SuiteAccess(verifier: s.verifier(envs: [.production, .sandbox]), stores: [holding, empty],
                            own: StubOwn(pairs: [.init(transaction: test, renewal: nil)]), catalog: testCatalog, clock: { t0 })
        #expect(await a.refresh()?.environment == .sandbox)
        #expect(await holding.held() == real)
        #expect(await empty.held() == real)
        #expect(await a.covers(bundleID: "org.example.ExampleUtil"))
    }
    @Test func aRealPurchaseReplacesALongerTestOne() async throws {
        let store = InMemoryEntitlementStore(value: try stored(env: "Sandbox", expires: t0 + 60 * day))
        let a = SuiteAccess(verifier: s.verifier(envs: [.production, .sandbox]), stores: [store],
                            own: StubOwn(pairs: [.init(transaction: s.transaction(original: "2", expires: t0 + day), renewal: nil)]),
                            catalog: testCatalog, clock: { t0 })
        await a.refresh()
        #expect(await store.held()?.environment == .production)
    }

    func lifetime(signed: Date, revoked: Date? = nil) -> String {
        var p: [String: Any] = ["bundleId": "org.example.ExampleUtil", "productId": "org.example.ExampleUtil.suite.ultimate.lifetime",
                                "originalTransactionId": "77", "environment": "Production",
                                "signedDate": signed.timeIntervalSince1970 * 1000]
        if let revoked { p["revocationDate"] = revoked.timeIntervalSince1970 * 1000 }
        return s.jws(p)
    }

    @Test func aRefundedLifetimeIsClearedAndStaysGone() async throws {
        let copy = try s.verifier().verify(transactionJWS: lifetime(signed: t0 - 9 * day), renewalJWS: nil, at: t0)
        let shared = InMemoryEntitlementStore(value: copy)
        let refund = lifetime(signed: t0 - day, revoked: t0 - day)
        // The app that sold it learns of the refund.
        let seller = SuiteAccess(verifier: s.verifier(), stores: [shared], own: RefundedOwn(proof: refund), catalog: testCatalog,
                                 clock: { t0 })
        #expect(await seller.refresh() == nil)
        #expect(await shared.held() == nil)
        // Another device still holds the old copy; the shared refund removes it there too.
        let device = InMemoryEntitlementStore(value: copy)
        let other = await access([device, shared])
        #expect(await other.refresh() == nil)
        #expect(await device.held() == nil)
        #expect(await shared.held() == nil)
    }
    @Test func aPurchaseSignedAfterARefundCounts() async throws {
        let store = InMemoryEntitlementStore()
        try await store.saveRevocations([lifetime(signed: t0 - 2 * day, revoked: t0 - 2 * day)])
        #expect(await access([store], own: [lifetime(signed: t0 - day)]).refresh() != nil)
    }
    @Test func anUnsignedRefundIsIgnored() async throws {
        let store = InMemoryEntitlementStore()
        let forged = Signer().jws(["productId": "org.example.ExampleUtil.suite.ultimate.lifetime", "originalTransactionId": "77",
                                   "revocationDate": t0.timeIntervalSince1970 * 1000])
        try await store.saveRevocations([forged])
        #expect(await access([store], own: [lifetime(signed: t0 - day)]).refresh() != nil)
    }

    @Test func anOlderRegistryDoesNotOverwriteABetterPurchase() async throws {
        let newer = try stored(env: "Production", bundle: "org.example.Newer", expires: t0 + 300 * day)
        let store = InMemoryEntitlementStore(value: newer)
        await access([store], own: [s.transaction(expires: t0 + day)]).refresh()
        #expect(await store.held() == newer)
    }
    @Test func sandboxCountsForTheInstallOnly() {
        #expect(SuiteEnvironment.accepted(isDebug: false, receiptFileName: "receipt", install: .sandbox) == [.production, .sandbox])
        #expect(SuiteEnvironment.accepted(isDebug: false, receiptFileName: "receipt", install: .production) == [.production])
        #expect(SuiteEnvironment.accepted(isDebug: false, receiptFileName: "receipt", install: nil) == [.production])
    }
}

private struct RefundedOwn: SuiteOwnSource {
    var proof: String
    func currentTransactions() async -> [SuiteJWSPair] { [] }
    func revokedTransactions() async -> [String] { [proof] }
}

private extension InMemoryEntitlementStore {
    func held() async -> SuiteEntitlement? { try? await load() }
}
