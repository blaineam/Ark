import Testing
import Foundation
@testable import MillerSuite

@Suite struct EnvironmentTests {
    @Test func debugAcceptsEverything() {
        #expect(SuiteEnvironment.accepted(isDebug: true, receiptFileName: nil) == [.production, .sandbox, .xcode])
    }
    @Test func aTestFlightInstallAcceptsSandbox() {
        #expect(SuiteEnvironment.accepted(isDebug: false, receiptFileName: "sandboxReceipt") == [.production, .sandbox])
    }
    @Test func anAppStoreInstallStaysProductionOnly() {
        #expect(SuiteEnvironment.accepted(isDebug: false, receiptFileName: "receipt") == [.production])
        #expect(SuiteEnvironment.accepted(isDebug: false, receiptFileName: nil) == [.production])
    }
    @Test func aDisabledCloudKitStoreIsInert() async throws {
        let store = CloudKitEntitlementStore(containerID: "iCloud.example.none", enabled: false)
        #expect(try await store.load() == nil)
        try await store.clear()
    }
    @Test func anUnprovisionedBuildNeverTouchesCloudKit() async throws {
        // The test host has no such container in its entitlements; on macOS that alone must make the store inert (a trap would crash the run).
        let store = CloudKitEntitlementStore(containerID: "iCloud.example.not.provisioned")
        #if os(macOS)
        #expect(try await store.load() == nil)
        #endif
    }
}
