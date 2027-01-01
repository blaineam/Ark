import Testing
import Foundation
import CryptoKit
@testable import MillerSuite

/// Certificates made for these tests, laid out like the App Store's: root, issuer, signing certificate. The signing ones are
/// valid through 2026 only, so at `t0` (January 2027) they have expired. No private key is kept.
private enum TestCertificate {
    static let root = der("MIIBXjCCAQWgAwIBAgIBATAKBggqhkjOPQQDAjAXMRUwEwYDVQQDDAxFeGFtcGxlIFJvb3QwHhcNMjAwMTAxMDAwMDAwWhcNNDAwMTAxMDAwMDAwWjAXMRUwEwYDVQQDDAxFeGFtcGxlIFJvb3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAT9vaiPqO93H+6wYfGf5w+de/nU8f//7aD4RxIXoBRdsGA+2IgIvwR3jtk9VIcML08l4Y0q5EbZcX6qGYLUXbLso0IwQDAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjAdBgNVHQ4EFgQUogIm1hohVhbnyaCHsugNf5+bh8UwCgYIKoZIzj0EAwIDRwAwRAIgMwiQLRk0UxapRLPvuN4/UyNGAwhYifPTSv1UEmr2Xu0CICdWACu6+QH9c6SBbdrOsBjxy0Ou4yA8OCWsJ22AfR+o")
    static let otherRoot = der("MIIBWzCCAQGgAwIBAgIBAjAKBggqhkjOPQQDAjAVMRMwEQYDVQQDDApPdGhlciBSb290MB4XDTIwMDEwMTAwMDAwMFoXDTQwMDEwMTAwMDAwMFowFTETMBEGA1UEAwwKT3RoZXIgUm9vdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABAeKCdayRfIVauKeNuYNduLPKl9+T1SnQrAsjKpZcUBbKvk+yjTRrsMzvdlYs/GZWVHq8JDyOeG4iFGmlas5LtSjQjBAMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMB0GA1UdDgQWBBS3+rfsZGWlZtovQcENUW6fBU1NujAKBggqhkjOPQQDAgNIADBFAiB02wtQXPhYkR12KV7+8JVSQje9+xcZ8usu5c8HS6rEsgIhAOUNJoEBHVYjY4Tkz7odw5pHKFmFwKdhg+XvDulfT2nK")
    /// Carries the App Store issuer marker.
    static let issuer = der("MIIBnDCCAUOgAwIBAgIBAzAKBggqhkjOPQQDAjAXMRUwEwYDVQQDDAxFeGFtcGxlIFJvb3QwHhcNMjAwMTAxMDAwMDAwWhcNNDAwMTAxMDAwMDAwWjAfMR0wGwYDVQQDDBRFeGFtcGxlIFN0b3JlIElzc3VlcjBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABIiGYyXzdymsi3tzAkScK99ATSedVJqhtUyiBsbK1CVZEbsSF39RlXEgMaZeoI0SD3IVxYEih+bZjtlhK3E2+4ujeDB2MBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgEGMB0GA1UdDgQWBBQurXQubOYGrTsAc1fJfkPUbj9zWjAfBgNVHSMEGDAWgBSiAibWGiFWFufJoIey6A1/n5uHxTAQBgoqhkiG92NkBgIBBAIFADAKBggqhkjOPQQDAgNHADBEAiBiJWN8T4cHMnN8S3rnL8wvpm/aCSTVamo7rbvlEgwB3wIgQlkBExB0yHrc6YQqFMfjjI4ZYcaKdecvy8IOH/VnKes=")
    static let plainIssuer = der("MIIBizCCATGgAwIBAgIBBDAKBggqhkjOPQQDAjAXMRUwEwYDVQQDDAxFeGFtcGxlIFJvb3QwHhcNMjAwMTAxMDAwMDAwWhcNNDAwMTAxMDAwMDAwWjAfMR0wGwYDVQQDDBRFeGFtcGxlIFBsYWluIElzc3VlcjBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABC0Y3bshic8cRG0EauAloSgE7GY6g6QtIqZt2jrX6ZwTmJt0gsZGpjW5mRJtc9y0LxPYSuEX7t5EKO6IajZVpeGjZjBkMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgEGMB0GA1UdDgQWBBR9bb1ESgejwPsmALfomWc7GUVcIjAfBgNVHSMEGDAWgBSiAibWGiFWFufJoIey6A1/n5uHxTAKBggqhkjOPQQDAgNIADBFAiEA4Nh9GkKmdKeOqasCyhKgETsPOqkGpMJusxIrjYDK1vcCIHQaBUCN1d8BMiD9Hw/SfHRNl82oRhcv7XF6H0aEymMl")
    /// Carries the App Store signing marker; issued by `issuer`.
    static let signing = der("MIIBoDCCAUagAwIBAgIBBTAKBggqhkjOPQQDAjAfMR0wGwYDVQQDDBRFeGFtcGxlIFN0b3JlIElzc3VlcjAeFw0yNjAxMDEwMDAwMDBaFw0yNzAxMDEwMDAwMDBaMCAxHjAcBgNVBAMMFUV4YW1wbGUgU3RvcmUgU2lnbmluZzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABNlZP70hca+CCQljmorcQvxvpT4Qs1ZEb3gJifdEzc5IeXNVMoqEiQH/s6MA6Wl+3UA/divJOJsiLgFKJWXM62qjcjBwMAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgeAMB0GA1UdDgQWBBQm5prI6ugAR4P0OJ7sbtADfJrSKDAfBgNVHSMEGDAWgBQurXQubOYGrTsAc1fJfkPUbj9zWjAQBgoqhkiG92NkBgsBBAIFADAKBggqhkjOPQQDAgNIADBFAiBnKYMoo+5+gfll4LpyjCxxcsQKGfuL/UH8HYHiex62ngIhAPNkWdziwKWEBHcKIP6KK7SNBmGcCgZFO8Jwx1EzIPWX")
    /// Issued by `issuer`, without the marker. An unrelated extension holds the marker's bytes as its value.
    static let unmarkedSigning = der("MIIBpDCCAUmgAwIBAgIBBjAKBggqhkjOPQQDAjAfMR0wGwYDVQQDDBRFeGFtcGxlIFN0b3JlIElzc3VlcjAeFw0yNjAxMDEwMDAwMDBaFw0yNzAxMDEwMDAwMDBaMCAxHjAcBgNVBAMMFUV4YW1wbGUgT3RoZXIgU2lnbmluZzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABGWWgLxzaUCTm5SlmMWTCLiZaV5irepkmDxYkY0RJ5/TERICFdbyAcrQm1KQ85dKV/65ZVya0DwjhTNe0jaLep2jdTBzMAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgeAMB0GA1UdDgQWBBT/+ZxU/2g3ZofzmweOGIZaQYIEljAfBgNVHSMEGDAWgBQurXQubOYGrTsAc1fJfkPUbj9zWjATBgMqAwQEDAYKKoZIhvdjZAYLATAKBggqhkjOPQQDAgNJADBGAiEA0pgQUU1m9+T8MK4V21iC5YRqNgH4qrPxN2jFLescDbECIQDKhNJ7NkVSnOtgly2BXdAmLOi7R6DyfFQxekYM9ciAXw==")
    /// Carries the marker, but issued by `plainIssuer`.
    static let signingFromPlainIssuer = der("MIIBnzCCAUagAwIBAgIBBzAKBggqhkjOPQQDAjAfMR0wGwYDVQQDDBRFeGFtcGxlIFBsYWluIElzc3VlcjAeFw0yNjAxMDEwMDAwMDBaFw0yNzAxMDEwMDAwMDBaMCAxHjAcBgNVBAMMFUV4YW1wbGUgVGhpcmQgU2lnbmluZzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABC9fg25x/D6WCbIwTvA0nuYFn4VZ1bLjCSScTGkF8kqZxZvlU6cbA7BWmx22s4oRZR3iVsq8eH8tuqScXpLHkMijcjBwMAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgeAMB0GA1UdDgQWBBTrExoFmjdHmFQYpS2M7ilunJQO+zAfBgNVHSMEGDAWgBR9bb1ESgejwPsmALfomWc7GUVcIjAQBgoqhkiG92NkBgsBBAIFADAKBggqhkjOPQQDAgNHADBEAiBzvNuDKdzF2vCgCH8b/8KQKTsJc4XBK7boKWBc2UN71wIgIBXN7tX5TXlfhyFU2E5lnkW9S6j0O/zdbIew16PMiGA=")

    private static func der(_ base64: String) -> Data { Data(base64Encoded: base64)! }
}

@Suite struct CertificateMarkerTests {
    @Test func findsTheMarkersWhereTheyAre() {
        #expect(CertificateMarker.appStoreLeaf.isPresent(in: TestCertificate.signing))
        #expect(CertificateMarker.appStoreIntermediate.isPresent(in: TestCertificate.issuer))
        #expect(CertificateMarker.appStoreLeaf.isPresent(in: TestCertificate.signingFromPlainIssuer))
    }
    @Test func saysNoWhereTheyAreNot() {
        #expect(!CertificateMarker.appStoreIntermediate.isPresent(in: TestCertificate.signing))
        #expect(!CertificateMarker.appStoreLeaf.isPresent(in: TestCertificate.issuer))
        #expect(!CertificateMarker.appStoreIntermediate.isPresent(in: TestCertificate.plainIssuer))
        #expect(!CertificateMarker.appStoreLeaf.isPresent(in: TestCertificate.root))
        // The same bytes inside another extension's value do not count.
        #expect(!CertificateMarker.appStoreLeaf.isPresent(in: TestCertificate.unmarkedSigning))
    }
    @Test func aDamagedCertificateHasNone() {
        let whole = TestCertificate.signing
        for length in 0..<whole.count { #expect(!CertificateMarker.appStoreLeaf.isPresent(in: whole.prefix(length))) }
        #expect(!CertificateMarker.appStoreLeaf.isPresent(in: whole + Data([0])))
        for index in whole.indices {
            for value: UInt8 in [0x00, 0x7F, 0x80, 0x84, 0xFF] {
                var changed = whole
                changed[index] = value
                _ = CertificateMarker.appStoreLeaf.isPresent(in: changed)   // any answer, never a trap
            }
        }
    }
    /// A slice does not start at index 0.
    @Test func readsASliceOfALargerBuffer() {
        let buffer = Data([1, 2, 3]) + TestCertificate.signing
        #expect(CertificateMarker.appStoreLeaf.isPresent(in: buffer.dropFirst(3)))
    }
}

@Suite struct AppleChainTrustTests {
    let trust = AppleChainTrust(rootCertificateDER: TestCertificate.root)
    let chain = [TestCertificate.signing, TestCertificate.issuer, TestCertificate.root]
    let whenSigned = t0 - 200 * day   // June 2026

    @Test func trustsAChainThatWasValidWhenItSigned() throws {
        #expect(try trust.leafKey(chain: chain, at: whenSigned).x963Representation.count == 65)
        #expect(throws: SuiteError.untrustedChain) { try trust.leafKey(chain: chain, at: t0) }
        #expect(throws: SuiteError.untrustedChain) { try trust.leafKey(chain: chain, at: t0 - 600 * day) }
    }
    @Test func theRootStaysPinned() {
        let other = AppleChainTrust(rootCertificateDER: TestCertificate.otherRoot)
        #expect(throws: SuiteError.untrustedChain) { try other.leafKey(chain: chain, at: whenSigned) }
        #expect(throws: SuiteError.untrustedChain) {
            try other.leafKey(chain: chain + [TestCertificate.otherRoot], at: whenSigned)
        }
    }
    @Test func bothMarkersAreNeeded() {
        #expect(throws: SuiteError.untrustedChain) {
            try trust.leafKey(chain: [TestCertificate.unmarkedSigning, TestCertificate.issuer, TestCertificate.root], at: whenSigned)
        }
        #expect(throws: SuiteError.untrustedChain) {
            try trust.leafKey(chain: [TestCertificate.signingFromPlainIssuer, TestCertificate.plainIssuer, TestCertificate.root],
                              at: whenSigned)
        }
    }
    /// A marked certificate that is only listed, but issued nothing here, does not help.
    @Test func theIssuerThatCountsIsTheOneThatIssued() {
        #expect(throws: SuiteError.untrustedChain) {
            try trust.leafKey(chain: [TestCertificate.signingFromPlainIssuer, TestCertificate.issuer, TestCertificate.plainIssuer,
                                      TestCertificate.root], at: whenSigned)
        }
    }
    /// StoreKit Testing in Xcode puts a single certificate of its own in the header.
    @Test func aSingleCertificateIsRefused() {
        #expect(throws: SuiteError.untrustedChain) { try trust.leafKey(chain: [TestCertificate.root], at: whenSigned) }
        #expect(throws: SuiteError.untrustedChain) { try trust.leafKey(chain: [], at: whenSigned) }
    }
}

/// Signatures are judged at the moment they were made.
@Suite struct SignedDateTests {
    /// Stands in for a signing certificate with an end date.
    struct ExpiringTrust: SuiteTrust {
        let key: P256.Signing.PublicKey
        let until: Date
        func leafKey(chain: [Data], at date: Date) throws -> P256.Signing.PublicKey {
            guard date <= until else { throw SuiteError.untrustedChain }
            return key
        }
    }
    let s = Signer()
    var verifier: SuiteVerifier {
        SuiteVerifier(trust: ExpiringTrust(key: s.key.publicKey, until: t0 - 100 * day), allowedBundleIDs: ["org.example.ExampleUtil"])
    }
    func lifetime(signed: Date?, revoked: Date? = nil) -> String {
        s.transaction(product: "org.example.ExampleUtil.suite.ultimate.lifetime", original: "7", expires: nil, revoked: revoked,
                      signed: signed)
    }

    @Test func aPurchaseOutlivesTheCertificateItWasSignedWith() throws {
        #expect(try verifier.verify(transactionJWS: lifetime(signed: t0 - 200 * day), renewalJWS: nil, at: t0).isLifetime)
        #expect(throws: SuiteError.untrustedChain) {
            try verifier.verify(transactionJWS: lifetime(signed: t0 - 50 * day), renewalJWS: nil, at: t0)
        }
    }
    @Test func theRenewalIsJudgedAtItsOwnDate() throws {
        let tx = s.transaction(expires: t0 + day, signed: t0 - 200 * day)
        func renewal(signed: Date) -> String {
            s.jws(["originalTransactionId": "1000", "autoRenewStatus": 1, "signedDate": signed.timeIntervalSince1970 * 1000])
        }
        #expect(try verifier.verify(transactionJWS: tx, renewalJWS: renewal(signed: t0 - 150 * day), at: t0).willAutoRenew)
        #expect(throws: SuiteError.untrustedChain) {
            try verifier.verify(transactionJWS: tx, renewalJWS: renewal(signed: t0 - 50 * day), at: t0)
        }
    }
    @Test func withoutASignedDateTodayDecides() {
        #expect(throws: SuiteError.untrustedChain) { try verifier.verify(transactionJWS: lifetime(signed: nil), renewalJWS: nil, at: t0) }
        #expect(throws: Never.self) { try s.verifier().verify(transactionJWS: lifetime(signed: nil), renewalJWS: nil, at: t0) }
    }
    @Test func aDateInTheFutureIsRefusedBeyondAClockError() throws {
        let v = s.verifier()
        #expect(try v.verify(transactionJWS: lifetime(signed: t0 + 0.6 * day), renewalJWS: nil, at: t0).isLifetime)
        #expect(throws: SuiteError.untrustedChain) { try v.verify(transactionJWS: lifetime(signed: t0 + 2 * day), renewalJWS: nil, at: t0) }
    }
    @Test func aRefundIsStillKnownAfterTheCertificateExpired() async throws {
        let copy = try verifier.verify(transactionJWS: lifetime(signed: t0 - 200 * day), renewalJWS: nil, at: t0)
        let store = InMemoryEntitlementStore(value: copy)
        try await store.saveRevocations([lifetime(signed: t0 - 150 * day, revoked: t0 - 151 * day)])
        let access = SuiteAccess(verifier: verifier, stores: [store], catalog: testCatalog, clock: { t0 })
        #expect(await access.refresh() == nil)
    }
}
