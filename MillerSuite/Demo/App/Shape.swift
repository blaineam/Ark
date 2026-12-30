//
//  PaywallArt.swift
//
//  The helpers and the shape an app uses to fill the paywall, compiled here so a change to the package cannot break them unseen.
//

import SwiftUI
import MillerSuite

/// One picture for a phone-width frame and one for a wide one, so nothing important is cropped on iPad or Mac.
struct PaywallPicture: View {
    let narrow: String, wide: String
    var focus: Alignment = .center
    var from: CGFloat = 520
    var body: some View {
        GeometryReader { g in SuiteFill(Image(g.size.width >= from ? wide : narrow), focus: focus).frame(width: g.size.width, height: g.size.height) }
    }
}

/// The icons in a bundle's picture, read from the registry the app already ships, so a picture can only show apps the plan covers.
/// `SuiteIconWall` never draws an icon twice, this app's own included (owner rule).
@MainActor enum PaywallBundles {
    private static let registry: SuiteCatalog.Registry? = Bundle.main.url(forResource: "miller-suite-registry", withExtension: "json")
        .flatMap { try? Data(contentsOf: $0) }.flatMap { try? JSONDecoder().decode(SuiteCatalog.Registry.self, from: $0) }

    static func ids(_ tier: SuiteTier) -> [String] {
        let games = registry?.games ?? [], utilities = registry?.utilities ?? []
        switch tier {
        case .playerWon: return games
        case .suite: return utilities
        case .ultimate:
            // One of each in turn, so both kinds show near the middle.
            return (0..<max(games.count, utilities.count)).flatMap { i in [utilities, games].compactMap { i < $0.count ? $0[i] : nil } }
        }
    }

    static func wall(_ tier: SuiteTier, own: String, colors: [Color]) -> SuiteIconWall {
        // Leaves out an app without a picture instead of showing an empty place.
        func icon(_ id: String) -> SuiteAppIcon? {
            #if canImport(UIKit)
            guard let picture = UIImage(named: "SuiteIcon-\(id)") else { return nil }
            return SuiteAppIcon(id: id, image: Image(uiImage: picture))
            #else
            guard let picture = NSImage(named: "SuiteIcon-\(id)") else { return nil }
            return SuiteAppIcon(id: id, image: Image(nsImage: picture))
            #endif
        }
        return SuiteIconWall(own: icon(own), others: ids(tier).compactMap(icon), colors: colors)
    }
}

extension SuiteShowcaseStyle {
    static let shape = SuiteShowcaseStyle(light: SuiteTheme(background: ["#FFFFFF", "#F4F1FF"], surface: "#F3EFFF", surfaceStroke: "#DCD3F7", accent: ["#6A3BE0", "#C2257F"], textPrimary: "#190F33", textSecondary: "#5C5475", titleDesign: .standard),
                                          dark: SuiteTheme(background: ["#0D0726", "#170D3D"], surface: "#1F1450", surfaceStroke: "#3B2C7A", accent: ["#7C4DFF", "#D6327F"], textPrimary: "#FFFFFF", textSecondary: "#C6BEEA", titleDesign: .rounded))
    static let one = SuiteShowcaseStyle(always: .dark, SuiteTheme(background: ["#0D0726", "#170D3D"], surface: "#1F1450", surfaceStroke: "#3B2C7A", accent: ["#7C4DFF", "#D6327F"], textPrimary: "#FFFFFF", textSecondary: "#C6BEEA"))
}

extension SuiteShowcaseContent {
    @MainActor static func shape(thanks: String? = nil, freePick: FreePick? = nil) -> SuiteShowcaseContent {
        func picture(_ name: String, from: CGFloat = 520) -> AnyViewBox { AnyViewBox(PaywallPicture(narrow: "Paywall-\(name)", wide: "Paywall-\(name)-wide", from: from)) }
        func pack(_ id: String, _ title: String, _ picture: String) -> Pack { Pack(productID: id, title: title, art: AnyViewBox(SuiteFill(Image("Paywall-\(picture)")))) }
        return SuiteShowcaseContent(
            appName: "Example",
            headline: String(localized: "Two short\nlines"),
            subheadline: String(localized: "One sentence under it."),
            hero: picture("hero"),
            sections: [
                .card(.init(title: String(localized: "A feature"),
                            detail: String(localized: "What it does."), prices: [.init("example.pack.a")],
                            artHeight: 206, art: picture("a"))),
                .pair(.init(title: String(localized: "Left"), detail: String(localized: "What it does."), artHeight: 168, art: picture("left", from: 300)),
                      .init(title: String(localized: "Right"), detail: String(localized: "What it does."), artHeight: 168, art: picture("right", from: 300))),
                .shelf(title: String(localized: "A row"), detail: String(localized: "What is in it."), packs: [
                    pack("example.pack.b", String(localized: "B"), "pack-b"),
                    pack("example.pack.c", String(localized: "C"), "pack-c")
                ], width: 208, aspect: 1.38),
                .grid(title: String(localized: "A grid"), detail: String(localized: "What is in it."), packs: [
                    pack("example.pack.d", String(localized: "D"), "pack-d")
                ]),
            ],
            featured: ["example.monthly", "example.yearly", "example.lifetime"],
            preselected: "example.yearly",
            bundlesTitle: String(localized: "Or unlock every game I make"),
            bundles: [
                .init(tier: .playerWon, title: String(localized: "Player Won"), detail: String(localized: "Example and every game."),
                      art: AnyViewBox(PaywallBundles.wall(.playerWon, own: "org.example", colors: [Color(red: 1.000, green: 0.357, blue: 0.553), Color(red: 0.478, green: 0.169, blue: 0.878)]))),
                .init(tier: .ultimate, title: String(localized: "Ultimate"), detail: String(localized: "Every app and every game."),
                      art: AnyViewBox(PaywallBundles.wall(.ultimate, own: "org.example", colors: [Color(red: 0.247, green: 0.420, blue: 1.000), Color(red: 0.627, green: 0.169, blue: 0.878)]))),
            ],
            freeNote: thanks ?? String(localized: "Free for everyone: the first one."),
            freePick: freePick,
            termsURL: URL(string: "https://example.org/terms")!,
            privacyURL: URL(string: "https://example.org/privacy")!)
    }
}

/// An app that keeps the suite's own purchase model needs only this.
@MainActor func shapeStore(own: any SuiteShowcaseStore, model: SuitePaywallModel) -> any SuiteShowcaseStore {
    SuiteCombinedShowcaseStore(own: own, bundles: SuiteModelShowcaseStore(model: model, names: ["example.lifetime": "Example Pro"], details: ["example.lifetime": "One time"], owns: { _, tier in tier == nil }))
}
