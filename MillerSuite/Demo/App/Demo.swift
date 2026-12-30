import SwiftUI
import Observation
import MillerSuite
#if os(macOS)
import AppKit
#endif

/// A made-up app that shows every part of the showcase paywall. Prices are invented for the test.
@MainActor @Observable final class DemoStore: SuiteShowcaseStore {
    var offers: [SuiteShowcaseOffer] = []
    var busy = false
    var message: String?
    let subs: Bool
    var claimed: String?
    func claim(_ id: String) { claimed = id; if let i = offers.firstIndex(where: { $0.id == id }) { offers[i].owned = true } }
    init(subs: Bool) { self.subs = subs }
    func load() async {
        guard offers.isEmpty else { return }
        var o: [SuiteShowcaseOffer] = subs ? [
            .init(id: "m", name: "Monthly", displayPrice: "$2.00", price: 2, term: .monthly(trialDays: nil)),
            .init(id: "y", name: "Yearly", displayPrice: "$15.00", price: 15, term: .yearly(trialDays: nil)),
            .init(id: "l", name: "Lifetime", displayPrice: "$40.00", price: 40, term: .once),
        ] : [
            .init(id: "all", name: "Everything", detail: "Now and later", displayPrice: "$15.00", price: 15, term: .once, terms: "One payment, no subscription. Packs added later are included."),
            .init(id: "fast", name: "Fast mode", displayPrice: "$3.00", price: 3, term: .once),
            .init(id: "hour", name: "One hour", displayPrice: "$1.00", price: 1, term: .consumable),
        ]
        for (i, n) in ["Dawn", "Harbor", "Meadow", "Summit"].enumerated() { o.append(.init(id: "p\(i)", name: n, displayPrice: "$2.00", price: 2, term: .once, owned: i == 2)) }
        o += [.init(id: "sm", name: "Monthly", displayPrice: "$10.00", price: 10, term: .monthly(trialDays: nil), bundle: .suite),
              .init(id: "sy", name: "Yearly", displayPrice: "$80.00", price: 80, term: .yearly(trialDays: 7), bundle: .suite),
              .init(id: "pm", name: "Monthly", displayPrice: "$8.00", price: 8, term: .monthly(trialDays: nil), bundle: .playerWon),
              .init(id: "py", name: "Yearly", displayPrice: "$100.00", price: 100, term: .yearly(trialDays: nil), bundle: .playerWon),
              .init(id: "um", name: "Monthly", displayPrice: "$18.00", price: 18, term: .monthly(trialDays: nil), bundle: .ultimate),
              .init(id: "uy", name: "Yearly", displayPrice: "$150.00", price: 150, term: .yearly(trialDays: nil), bundle: .ultimate),
              .init(id: "ul", name: "Lifetime", displayPrice: "$500.00", price: 500, term: .once, bundle: .ultimate)]
        offers = o
    }
    func buy(_ id: String) async -> SuiteShowcaseOutcome {
        busy = true; try? await Task.sleep(for: .milliseconds(400)); busy = false
        if let i = offers.firstIndex(where: { $0.id == id }) { offers[i].owned = true }
        return .bought
    }
    func restore() async { message = "Purchases restored." }
}

struct Hills: View {
    var colors: [Color], sun: Color
    var body: some View {
        GeometryReader { g in
            ZStack {
                LinearGradient(colors: colors, startPoint: .top, endPoint: .bottom)
                Circle().fill(sun).frame(width: min(g.size.width, g.size.height) * 0.42).position(x: g.size.width * 0.66, y: g.size.height * 0.34)
                ForEach(0..<3, id: \.self) { k in
                    Path { p in
                        let base: CGFloat = g.size.height * (0.62 + 0.13 * CGFloat(k))
                        p.move(to: CGPoint(x: 0, y: g.size.height))
                        let turns = 5 + Double(k) * 2, shift = Double(k) * 2, height = Double(g.size.height) * 0.09
                        for i in 0...40 {
                            let x = Double(i) / 40, rise: Double = sin(x * turns + shift) * height
                            p.addLine(to: CGPoint(x: CGFloat(x) * g.size.width, y: base - CGFloat(rise)))
                        }
                        p.addLine(to: CGPoint(x: g.size.width, y: g.size.height)); p.closeSubpath()
                    }.fill(colors[k % colors.count].opacity(0.55)).colorMultiply(Color(white: 0.75 - 0.2 * Double(k)))
                }
            }
        }
    }
}

@MainActor func icons(_ tier: SuiteTier) -> SuiteIconWall {
    let names = ["bolt.fill", "leaf.fill", "camera.fill", "moon.fill", "flame.fill", "drop.fill", "star.fill", "heart.fill", "globe", "airplane", "bell.fill", "book.fill", "cloud.fill", "gift.fill", "key.fill", "music.note"]
    let n = tier == .ultimate ? 16 : tier == .suite ? 12 : 8
    func icon(_ s: String) -> SuiteAppIcon { SuiteAppIcon(id: s, image: render(s)) }
    return SuiteIconWall(own: icon("bolt.fill"), others: names.prefix(n).map { icon($0) }, colors: tier == .suite ? [.blue, .cyan] : [.pink, .purple])
}
@MainActor func render(_ symbol: String) -> Image {
    let sum: Int = symbol.utf8.reduce(0) { $0 &* 31 &+ Int($1) }, hue: Double = Double(abs(sum) % 100) / 100
    let v = Image(systemName: symbol).font(.system(size: 50)).foregroundStyle(.white).frame(width: 100, height: 100).background(Color(hue: hue, saturation: 0.7, brightness: 0.6))
    let r = ImageRenderer(content: v); r.scale = 2
    guard let cg = r.cgImage else { return Image(systemName: symbol) }
    return Image(decorative: cg, scale: 2)
}

@MainActor func demoContent(subs: Bool, store: DemoStore) -> SuiteShowcaseContent {
    let pal: [([Color], Color)] = [([.indigo, .purple, .pink], .white), ([.blue, .cyan, .teal], .white), ([.purple, .pink, .orange], .white), ([.black, .indigo, .blue], .cyan)]
    let packs = ["Dawn", "Harbor", "Meadow", "Summit"].enumerated().map { i, n in SuiteShowcaseContent.Pack(productID: "p\(i)", title: n, art: AnyViewBox(Hills(colors: pal[i].0, sun: pal[i].1))) }
    let sky = AnyViewBox(ZStack { Hills(colors: [.indigo, .purple, .pink], sun: .white); SuiteConfetti(colors: [.white, .pink, .cyan], count: 26) })
    let burst = SuiteScene.Layer(AnyViewBox(SuiteFirework(colors: [.pink, .white]).aspectRatio(1, contentMode: .fit)), at: UnitPoint(x: 0.22, y: 0.3), size: 0.34)
    let plane = SuiteScene.Layer(AnyViewBox(Image(systemName: "paperplane.fill").resizable().scaledToFit().foregroundStyle(.white)), at: UnitPoint(x: 0.5, y: 0.42), size: 0.36, move: .bob(0.02, seconds: 4))
    typealias C = SuiteShowcaseContent
    let every = C.Card(title: "One picture, every place", detail: "Each one has its own light and color.",
                       art: AnyViewBox(HStack(spacing: 2) { ForEach(0..<4, id: \.self) { Hills(colors: pal[$0].0, sun: pal[$0].1) } }))
    let plan = C.Card(title: "Plan ahead", detail: "Set it once and it keeps going.", artHeight: 170, art: AnyViewBox(Hills(colors: [.blue, .indigo], sun: .cyan)))
    let party = C.Card(title: "Celebrate", detail: "Confetti when you arrive.", artHeight: 170,
                       art: AnyViewBox(ZStack { LinearGradient(colors: [.red, .pink], startPoint: .top, endPoint: .bottom); SuiteConfetti(colors: [.white, .cyan]) }))
    let fastPrices: [C.Price] = subs ? [] : [C.Price("hour", label: "One hour"), C.Price("fast", label: "For good")]
    let fast = C.Card(title: "Fast mode", detail: "Skip the wait, for an hour or for good.", prices: fastPrices, art: AnyViewBox(SuiteFirework(colors: [.cyan, .white]).background(Color.indigo)))
    let bundles = [C.Bundle(tier: .playerWon, title: "Player Won", detail: "Example and every game.", art: AnyViewBox(icons(.playerWon))),
                   C.Bundle(tier: .suite, title: "Miller Suite", detail: "Example and every utility.", art: AnyViewBox(icons(.suite))),
                   C.Bundle(tier: .ultimate, title: "Ultimate", detail: "Every app and every game.", art: AnyViewBox(icons(.ultimate)))]
    let titles = Dictionary(uniqueKeysWithValues: packs.map { ($0.id, $0.title) })
    let pick = C.FreePick(productIDs: ["p0", "p1", "p3"], note: "One place is free. Choose the one you like best.", confirmation: "You can keep one place free, once. It can’t be changed later.",
                          button: { id in "Keep \(titles[id] ?? "it") free" }, claim: { store.claim($0) })
    let sections: [C.Section] = [.card(every), .shelf(title: "Places", detail: "Your first one is free.", packs: packs), .pair(plan, party), .card(fast),
                                 .grid(title: "Or pick from the grid", detail: "Tap one and it’s ready to buy.", packs: packs)]
    return C(appName: "Example", headline: "Every view,\nall yours", subheadline: "Four new places to see, a faster way to get there, and nothing in between.",
             hero: AnyViewBox(SuiteScene(background: sky, layers: [burst, plane])), sections: sections,
             featured: subs ? ["m", "y", "l"] : ["all", "fast"], preselected: subs ? "y" : "all", bundlesTitle: "Or unlock everything I make", bundles: bundles,
             freeNote: "Free for everyone: the first place you choose.", freePick: subs || store.claimed != nil ? nil : pick,
             termsURL: URL(string: "https://example.org/terms")!, privacyURL: URL(string: "https://example.org/privacy")!)
}

let demoStyle = SuiteShowcaseStyle(
    light: SuiteTheme(background: ["#FFFFFF", "#F4F1FF"], surface: "#F3EFFF", surfaceStroke: "#DCD3F7", accent: ["#6A3BE0", "#C2257F"], textPrimary: "#190F33", textSecondary: "#5C5475"),
    dark: SuiteTheme(background: ["#0D0726", "#170D3D"], surface: "#1F1450", surfaceStroke: "#3B2C7A", accent: ["#7C4DFF", "#D6327F"], textPrimary: "#FFFFFF", textSecondary: "#C6BEEA"))

@main struct DemoApp: App {
    private let args = ProcessInfo.processInfo.arguments
    @State private var store = DemoStore(subs: ProcessInfo.processInfo.arguments.contains("-subs"))
    var body: some Scene {
        WindowGroup {
            let subs = args.contains("-subs")
            SuiteShowcaseView(store: store, content: demoContent(subs: subs, store: store), style: demoStyle, focus: args.contains("-focus") ? "p1" : nil, onBought: { _ in })
                .environment(\.suiteShowcaseStill, args.contains("-still"))
                .preferredColorScheme(args.contains("-dark") ? .dark : args.contains("-light") ? .light : nil)
                #if os(macOS)
                .task {
                    guard let i = args.firstIndex(of: "-shot") else { return }
                    try? await Task.sleep(for: .seconds(3))
                    if let v = NSApp.windows.first(where: \.isVisible)?.contentView, let rep = v.bitmapImageRepForCachingDisplay(in: v.bounds) {
                        v.cacheDisplay(in: v.bounds, to: rep)
                        try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: args[i + 1]))
                    }
                    exit(0)
                }
                #endif
        }
    }
}
