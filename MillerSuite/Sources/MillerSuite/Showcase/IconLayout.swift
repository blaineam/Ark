import Foundation

/// Where the icons go in a bundle's picture. Pure, so "the same app icon is never shown twice" is a test and not a habit.
public enum SuiteIconLayout {
    static let slope = -12.0
    /// Space from one icon's centre to the next, in icon widths.
    static let pitch = 1.2

    /// The positions in `ids` to keep: the first of each id, in order. Case does not make two apps out of one.
    public static func unique(_ ids: [String]) -> [Int] {
        var seen = Set<String>()
        return ids.indices.filter { seen.insert(ids[$0].lowercased()).inserted }
    }

    /// Every place that shows in a `width` by `height` picture, nearest the middle first. The icons grow until there are at most `count`
    /// places, so each place gets its own icon and none is left empty.
    public static func slots(count: Int, width: Double, height: Double, minSide: Double) -> (side: Double, centers: [CGPoint]) {
        guard count > 0, width > 0, height > 0, minSide > 0 else { return (max(0, minSide), []) }
        let a = slope * .pi / 180
        var side = minSide
        while true {
            let step = side * pitch, reach = side / 2 * (abs(cos(a)) + abs(sin(a))), n = Int((width * width + height * height).squareRoot() / step) + 2
            var found: [(distance: Double, at: CGPoint)] = []
            for row in -n...n {
                for column in -n...n {
                    let u = Double(column) * step + (row.isMultiple(of: 2) ? 0 : step / 2), v = Double(row) * step
                    let x = u * cos(a) - v * sin(a) + width / 2, y = u * sin(a) + v * cos(a) + height / 2
                    guard x + reach > 1, x - reach < width - 1, y + reach > 1, y - reach < height - 1 else { continue }
                    found.append((((x - width / 2) * (x - width / 2) + (y - height / 2) * (y - height / 2)).squareRoot(), CGPoint(x: x, y: y)))
                }
            }
            if found.count <= count { return (side, found.sorted { $0.distance < $1.distance }.map(\.at)) }
            side *= 1.03
        }
    }
}
