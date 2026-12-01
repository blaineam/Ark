import CoreGraphics
import Foundation
// vmres list | vmres set <pointsW> <pointsH> [hidpi=1] | vmres get
let id = CGMainDisplayID()
func modes() -> [CGDisplayMode] {
    let opts = [kCGDisplayShowDuplicateLowResolutionModes: kCFBooleanTrue] as CFDictionary
    return (CGDisplayCopyAllDisplayModes(id, opts) as? [CGDisplayMode]) ?? []
}
func desc(_ m: CGDisplayMode) -> String { "\(m.width)x\(m.height) pts, \(m.pixelWidth)x\(m.pixelHeight) px, scale \(Double(m.pixelWidth)/Double(m.width)), \(Int(m.refreshRate))Hz" }
let a = CommandLine.arguments
switch a.count > 1 ? a[1] : "get" {
case "list":
    for m in modes() where m.pixelWidth >= 2 * m.width { print(desc(m)) }
case "set":
    guard a.count >= 4, let w = Int(a[2]), let h = Int(a[3]) else { print("usage: set W H"); exit(2) }
    let wantScale = a.count > 4 ? Int(a[4]) ?? 2 : 2
    guard let m = modes().first(where: { $0.width == w && $0.height == h && $0.pixelWidth == w * wantScale }) else { print("no such mode"); exit(3) }
    var cfg: CGDisplayConfigRef?
    CGBeginDisplayConfiguration(&cfg)
    CGConfigureDisplayWithDisplayMode(cfg, id, m, nil)
    let r = CGCompleteDisplayConfiguration(cfg, .forSession)
    print("set \(desc(m)) -> \(r == .success ? "ok" : "error \(r.rawValue)")")
    exit(r == .success ? 0 : 1)
default:
    if let m = CGDisplayCopyDisplayMode(id) { print(desc(m)) }
}
