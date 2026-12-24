import Foundation
import Security
#if canImport(CloudKit)
import CloudKit
#endif

/// A place the portable entitlement is kept. Stores hold the JWS pair; none is trusted without `SuiteVerifier`.
public protocol SuiteEntitlementStore: Sendable {
    var name: String { get }
    func load() async throws -> SuiteEntitlement?
    func save(_ entitlement: SuiteEntitlement) async throws
    func clear() async throws
}

public actor InMemoryEntitlementStore: SuiteEntitlementStore {
    public nonisolated let name: String
    private var value: SuiteEntitlement?
    public var saves = 0
    public init(name: String = "memory", value: SuiteEntitlement? = nil) { self.name = name; self.value = value }
    public func load() async throws -> SuiteEntitlement? { value }
    public func save(_ e: SuiteEntitlement) async throws { value = e; saves += 1 }
    public func clear() async throws { value = nil }
}

/// Keychain item shared by every suite app through an access group (`<TeamID>.<shared group>`).
/// `synchronizable` additionally rides iCloud Keychain for people who have it on.
public struct KeychainEntitlementStore: SuiteEntitlementStore {
    public let name = "keychain"
    private let accessGroup: String?
    private let service: String
    private let synchronizable: Bool

    public init(accessGroup: String?, service: String, synchronizable: Bool = false) {
        self.accessGroup = accessGroup; self.service = service; self.synchronizable = synchronizable
    }

    private func query() -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                kSecAttrAccount as String: "current",
                                kSecAttrSynchronizable as String: synchronizable ? kCFBooleanTrue as Any : kCFBooleanFalse as Any]
        if let accessGroup { q[kSecAttrAccessGroup as String] = accessGroup }
        return q
    }

    public func load() async throws -> SuiteEntitlement? {
        var q = query(); q[kSecReturnData as String] = true; q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = out as? Data else { throw SuiteError.store("keychain read \(status)") }
        return try SuiteEntitlement.decode(data)
    }

    public func save(_ e: SuiteEntitlement) async throws {
        let data = try e.encoded()
        let update = SecItemUpdate(query() as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if update == errSecSuccess { return }
        guard update == errSecItemNotFound else { throw SuiteError.store("keychain update \(update)") }
        var add = query()
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else { throw SuiteError.store("keychain add \(status)") }
    }

    public func clear() async throws {
        let status = SecItemDelete(query() as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw SuiteError.store("keychain delete \(status)") }
    }
}

#if canImport(CloudKit)
/// One record, `SuiteEntitlement/current`, in the owner's private database of the shared container
/// (the suite's shared `iCloud.` container). Needs the container in every app's entitlements; never touches our servers.
public struct CloudKitEntitlementStore: SuiteEntitlementStore {
    public let name = "cloudkit"
    private let containerID: String
    private let enabled: Bool
    /// `enabled: false` makes the store inert (load finds nothing, save and clear do nothing) instead of touching CloudKit.
    /// `CKContainer(identifier:)` traps when the container is not in the app's entitlements, so apps pass the same build flag that adds the
    /// entitlement. On macOS the entitlement is also read from the signed binary, so a missing one disables the store on its own.
    public init(containerID: String, enabled: Bool = true) {
        self.init(containerID: containerID, enabled: enabled, isProvisioned: CloudKitEntitlementStore.isProvisioned)
    }

    /// `isProvisioned` is asked once, here, so tests can stand in for the platform check.
    init(containerID: String, enabled: Bool, isProvisioned: (String) -> Bool) {
        self.containerID = containerID
        self.enabled = enabled && isProvisioned(containerID)
    }

    /// False when the container is missing from this build's entitlements. macOS reads the entitlement from the signed binary. Elsewhere
    /// there is no public way to read entitlements, so ask the system for the container: it answers nil, never traps, when the build does not
    /// carry it (TestFlight KeyStone 1.0.3 (74) crashed at launch on exactly this). The same nil can also mean iCloud Drive is off or the
    /// user is signed out; the store then stays inert and the keychain store still answers.
    static func isProvisioned(_ containerID: String) -> Bool {
        #if os(macOS)
        guard let task = SecTaskCreateFromSelf(nil),
              let value = SecTaskCopyValueForEntitlement(task, "com.apple.developer.icloud-container-identifiers" as CFString, nil) else { return false }
        return (value as? [String])?.contains(containerID) ?? false
        #else
        return FileManager.default.url(forUbiquityContainerIdentifier: containerID) != nil
        #endif
    }

    private var recordID: CKRecord.ID { CKRecord.ID(recordName: "current") }
    private var db: CKDatabase { CKContainer(identifier: containerID).privateCloudDatabase }

    public func load() async throws -> SuiteEntitlement? {
        guard enabled else { return nil }
        do {
            let record = try await db.record(for: recordID)
            guard let data = record["payload"] as? Data else { return nil }
            return try SuiteEntitlement.decode(data)
        } catch let e as CKError where e.code == .unknownItem || e.code == .zoneNotFound { return nil }
    }

    public func save(_ e: SuiteEntitlement) async throws {
        guard enabled else { return }
        let data = try e.encoded()
        let record: CKRecord
        do { record = try await db.record(for: recordID) }
        catch let err as CKError where err.code == .unknownItem { record = CKRecord(recordType: "SuiteEntitlement", recordID: recordID) }
        record["payload"] = data as CKRecordValue
        _ = try await db.save(record)
    }

    public func clear() async throws {
        guard enabled else { return }
        do { _ = try await db.deleteRecord(withID: recordID) } catch let e as CKError where e.code == .unknownItem {}
    }
}
#endif
