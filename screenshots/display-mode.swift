// display-mode.swift — list / get / set the main display's resolution (incl.
// HiDPI "looks like" scaled modes), so screenshots capture at a chosen point
// size. Used to make a menu-bar popover fill more of the frame.
//
//   swift display-mode.swift current
//   swift display-mode.swift list
//   swift display-mode.swift set 1440 900     # point size; picks the HiDPI mode
import CoreGraphics
import Foundation

let display = CGMainDisplayID()
let opts = [kCGDisplayShowDuplicateLowResolutionModes as String: true] as CFDictionary
let modes = (CGDisplayCopyAllDisplayModes(display, opts) as? [CGDisplayMode]) ?? []

func scaleOf(_ m: CGDisplayMode) -> Int { m.width > 0 ? m.pixelWidth / m.width : 1 }
func desc(_ m: CGDisplayMode) -> String {
    "\(m.width)x\(m.height)  px:\(m.pixelWidth)x\(m.pixelHeight)  scale:\(scaleOf(m))"
}

let args = CommandLine.arguments
switch args.count >= 2 ? args[1] : "current" {
case "current":
    if let m = CGDisplayCopyDisplayMode(display) { print("\(m.width) \(m.height) \(m.pixelWidth) \(m.pixelHeight)") }
case "list":
    for m in modes { print(desc(m)) }
case "set":
    guard args.count >= 4, let w = Int(args[2]), let h = Int(args[3]) else { exit(2) }
    // Prefer a HiDPI (scale 2) mode at that point size.
    let matching: [CGDisplayMode] = modes.filter { $0.width == w && $0.height == h }
    let cand: [CGDisplayMode] = matching.sorted { scaleOf($0) > scaleOf($1) }
    guard let m = cand.first else { FileHandle.standardError.write("no mode \(w)x\(h)\n".data(using:.utf8)!); exit(1) }
    let cfg = UnsafeMutablePointer<CGDisplayConfigRef?>.allocate(capacity: 1)
    CGBeginDisplayConfiguration(cfg)
    CGConfigureDisplayWithDisplayMode(cfg.pointee, display, m, nil)
    CGCompleteDisplayConfiguration(cfg.pointee, .permanently)
    print("set \(desc(m))")
default: exit(2)
}
