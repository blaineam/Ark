import Testing
@testable import MillerSuite

struct ReissuedIDTests {
    @Test func aNumberedSubscriptionIsTheSamePlan() throws {
        let id = try #require(SuiteProductID.parse("com.example.app.suite.ultimate.monthly2"))
        #expect(id.tier == .ultimate && id.period == .monthly && id.belongs(to: "com.example.app"))
    }

    @Test func onlyADeclaredPlanIsNumbered() {
        let declared = ["ultimate.monthly2", "ultimate.yearly3"]
        #expect(SuiteProductID.reissueSuffix(declared, tier: .ultimate, period: .monthly) == "2")
        #expect(SuiteProductID.reissueSuffix(declared, tier: .ultimate, period: .yearly) == "3")
        #expect(SuiteProductID.reissueSuffix(declared, tier: .playerWon, period: .monthly) == "")
        #expect(SuiteProductID.reissueSuffix([], tier: .ultimate, period: .yearly) == "")
        #expect(SuiteProductID.reissueSuffix(["ultimate.lifetime2", "ultimate.monthly1", "ultimate.monthlyx"], tier: .ultimate, period: .lifetime) == "")
        #expect(SuiteProductID.reissueSuffix(["ultimate.monthly1", "ultimate.monthly02"], tier: .ultimate, period: .monthly) == "")
    }

    @Test func anIdIsPlainWhereNothingIsDeclared() {
        #expect(SuiteProductID(bundleID: "com.example.app", tier: .ultimate, period: .yearly).string == "com.example.app.suite.ultimate.yearly")
    }

    @Test func otherSuffixesAreNotPlans() {
        for period in ["monthly1", "monthly02", "monthlyx", "lifetime2", "2", "monthly2x"] {
            #expect(SuiteProductID.parse("com.example.app.suite.ultimate.\(period)") == nil, "\(period)")
        }
    }
}
