import Testing
@testable import MillerSuite

struct DeadlineTests {
    @Test func aQuickAnswerComesThrough() async throws {
        #expect(try await SuiteDeadline.run(.seconds(5)) { 7 } == 7)
    }

    @Test func aCallThatNeverReturnsIsGivenUpOn() async {
        await #expect(throws: SuiteDeadline.Expired.self) {
            try await SuiteDeadline.run(.milliseconds(50)) {
                // Never resumes and ignores cancellation, like an unanswered StoreKit request.
                await withUnsafeContinuation { (_: UnsafeContinuation<Void, Never>) in }
            }
        }
    }
}
