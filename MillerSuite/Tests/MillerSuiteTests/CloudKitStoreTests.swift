import Foundation
import Testing
@testable import MillerSuite

#if canImport(CloudKit)
/// TestFlight crash: `CKContainer(identifier:)` traps (EXC_BREAKPOINT) when the signed app does not carry the container.
/// An unprovisioned store must report "nothing there" instead of taking the app down at launch.
@Suite struct CloudKitStoreTests {
    static let sample = SuiteEntitlement(tier: .suite, productID: "com.example.app.suite.suite.yearly", sourceBundleID: "com.example.app",
                                         originalTransactionID: "1", expiresAt: Date(timeIntervalSince1970: 1_900_000_000), willAutoRenew: true,
                                         environment: .production, transactionJWS: "x")
    static let missing = "iCloud.com.example.not-in-this-binary"

    @Test func containerMissingFromTheBuildLoadsNothing() async throws {
        let store = CloudKitEntitlementStore(containerID: Self.missing)
        #expect(try await store.load() == nil)
        try await store.save(Self.sample)
        try await store.clear()
    }

    @Test func platformCheckSaysNoForAContainerThisBinaryLacks() {
        #expect(CloudKitEntitlementStore.isProvisioned(Self.missing) == false)
    }

    @Test func theProvisionedCheckIsAskedAndGatesTheStore() async throws {
        final class Asked: @unchecked Sendable { var ids: [String] = [] }
        let asked = Asked()
        let off = CloudKitEntitlementStore(containerID: Self.missing, enabled: true, isProvisioned: { asked.ids.append($0); return false })
        #expect(asked.ids == [Self.missing])
        #expect(try await off.load() == nil)
    }
}
#endif
