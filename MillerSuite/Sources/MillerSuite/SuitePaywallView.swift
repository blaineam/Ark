#if canImport(SwiftUI) && canImport(StoreKit)
import SwiftUI
import StoreKit

/// One sheet every suite app shows from a "Miller Suite" row in its Settings. Prices come from StoreKit
/// (`displayPrice`), never from this package. Shows only the tiers the app's family sells.
@MainActor @Observable
public final class SuitePaywallModel {
    public struct Offer: Identifiable, Sendable {
        public let id: String
        public let tier: SuiteTier
        public let period: SuitePeriod
        public let displayPrice: String
        public let trialDays: Int?
        fileprivate let product: Product?
    }

    public private(set) var offers: [Offer] = []
    public private(set) var message: String?
    public private(set) var busy = false
    public var onPurchased: (@MainActor () async -> Void)?

    private let bundleID: String
    private let family: AppFamily

    public init(bundleID: String, family: AppFamily) { self.bundleID = bundleID; self.family = family }

    public func load() async {
        busy = true; defer { busy = false }
        let ids = StoreKitSuiteSource.productIDs(bundleID: bundleID, family: family)
        do {
            let products = try await Product.products(for: ids)
            offers = products.compactMap { p -> Offer? in
                guard let pid = SuiteProductID.parse(p.id) else { return nil }
                var days: Int?
                if let o = p.subscription?.introductoryOffer, o.paymentMode == .freeTrial, o.period.unit == .day { days = o.period.value }
                if let o = p.subscription?.introductoryOffer, o.paymentMode == .freeTrial, o.period.unit == .week { days = o.period.value * 7 }
                return Offer(id: p.id, tier: pid.tier, period: pid.period, displayPrice: p.displayPrice, trialDays: days, product: p)
            }.sorted { ($0.tier, $0.period == .yearly ? 1 : 0) < ($1.tier, $1.period == .yearly ? 1 : 0) }
            message = offers.isEmpty ? "Subscriptions are not available right now." : nil
        } catch { message = "Could not reach the App Store. Try again later." }
    }

    public func buy(_ offer: Offer) async {
        guard let product = offer.product else { return }
        busy = true; defer { busy = false }
        do {
            switch try await product.purchase() {
            case .success(let result):
                if case .verified(let tx) = result { await tx.finish(); await onPurchased?() }
                else { message = "The purchase could not be verified." }
            case .pending: message = "The purchase is waiting for approval."
            case .userCancelled: break
            @unknown default: break
            }
        } catch { message = "The purchase did not complete." }
    }

    public func restore() async {
        busy = true; defer { busy = false }
        do { try await AppStore.sync(); await onPurchased?(); message = "Purchases restored." }
        catch { message = "Could not restore purchases." }
    }
}

public struct SuitePaywallView: View {
    @State private var model: SuitePaywallModel
    private let appName: String
    private let covers: String
    @Environment(\.dismiss) private var dismiss

    /// - Parameters:
    ///   - appName: shown in the header.
    ///   - covers: one sentence naming what the subscription unlocks (for example "every app in the Suite").
    public init(model: SuitePaywallModel, appName: String, covers: String) {
        _model = State(initialValue: model); self.appName = appName; self.covers = covers
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("Miller Suite").font(.largeTitle.bold())
                    Text("\(appName) is part of the Miller Suite. \(covers)").font(.headline)
                    ForEach(model.offers) { offer in
                        Button { Task { await model.buy(offer) } } label: {
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(title(offer)).font(.headline)
                                    if let d = offer.trialDays { Text("\(d)-day free trial").font(.subheadline).foregroundStyle(.secondary) }
                                }
                                Spacer()
                                Text("\(offer.displayPrice) / \(offer.period == .yearly ? "year" : "month")").font(.headline)
                            }
                            .padding().frame(maxWidth: .infinity)
                            .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
                        }
                        .buttonStyle(.plain).disabled(model.busy)
                    }
                    if let message = model.message { Text(message).font(.footnote).foregroundStyle(.secondary) }
                    Text(SuiteCopy.subscriptionOnly).font(.footnote).foregroundStyle(.secondary)
                    Text(SuiteCopy.supportNote).font(.footnote).foregroundStyle(.secondary)
                        .accessibilityIdentifier(SuiteCopy.accessibilityID)
                    Button("Restore purchases") { Task { await model.restore() } }.disabled(model.busy)
                }
                .padding()
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
        }
        .task { await model.load() }
    }

    private func title(_ o: SuitePaywallModel.Offer) -> String {
        let name: String
        switch o.tier { case .suite: name = "Suite"; case .playerWon: name = "Player Won"; case .ultimate: name = "Ultimate" }
        return name + (o.period == .yearly ? " Yearly" : " Monthly")
    }
}
#endif
