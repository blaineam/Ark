#if canImport(SwiftUI)
import SwiftUI

/// The picture on the plans button. It is the only place that says what it looks like: change it here.
struct SuitePlansGlyph: View {
    var filled: Bool
    var body: some View { Image(systemName: filled ? "diamond.fill" : "diamond") }
}

/// The way to the paywall from a screen people see often. An icon on a tile in the app's colors until something is owned, then
/// a small gray outline in the same place. It pulses twice when it appears (never with Reduce Motion) and shows no price. The app places it where it
/// covers nothing, and leaves it out when it has nothing to sell.
public struct SuitePlansButton: View {
    private let owned: Bool
    private let title: String?
    private let colors: [Color]
    private let onColor: Color
    private let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// 0 starts a pulse, 1 is done and invisible.
    @State private var pulse: CGFloat = 1

    /// - Parameters:
    ///   - owned: true once the person owns any pack or plan, or bought the app when it was paid.
    ///   - colors: the app's brand colors, one or two. No yellow or gold.
    ///   - onColor: what is readable on them.
    ///   - compact: kept for callers; the button is always an icon.
    ///   - title: what VoiceOver says, already localized. The default is "Packs and plans".
    public init(owned: Bool, colors: [Color], onColor: Color = .white, compact: Bool = false, title: String? = nil, action: @escaping () -> Void) {
        self.owned = owned; self.colors = colors.isEmpty ? [.accentColor] : colors; self.onColor = onColor
        self.title = title; self.action = action
    }

    private var tile: RoundedRectangle { RoundedRectangle(cornerRadius: 12, style: .continuous) }
    private var label: String { title ?? SuiteShowcaseCopy.text("plansButton") }

    public var body: some View {
        Button(action: action) {
            if owned {
                SuitePlansGlyph(filled: false).font(.body).foregroundStyle(.secondary)
                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            } else {
                SuitePlansGlyph(filled: true).font(.title3.weight(.semibold)).foregroundStyle(onColor)
                    .frame(width: 40, height: 40)
                    .background(LinearGradient(colors: colors, startPoint: .topLeading, endPoint: .bottomTrailing), in: tile)
                    .overlay { tile.stroke(colors[0], lineWidth: 2).scaleEffect(1 + 0.3 * pulse).opacity(Double(1 - pulse)).allowsHitTesting(false) }
                    .shadow(color: colors[0].opacity(0.45), radius: 8, y: 3)
                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier("SuitePlansButton")
        .task(id: owned) {
            guard !owned, !reduceMotion else { return }
            for _ in 0..<2 {
                try? await Task.sleep(for: .seconds(0.6))
                if Task.isCancelled { return }
                pulse = 0
                try? await Task.sleep(for: .milliseconds(30))
                withAnimation(.easeOut(duration: 1.1)) { pulse = 1 }
                try? await Task.sleep(for: .seconds(1.1))
            }
        }
    }
}
#endif
