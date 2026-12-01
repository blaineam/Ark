// gen-gradient.swift — write a diagonal 3-stop gradient PNG.
//   swift gen-gradient.swift out.png 4096 3072 06b6d4 8b5cf6 ec4899
import AppKit
let a = CommandLine.arguments
let out = a[1]
let w = CGFloat(Int(a[2]) ?? 2880), h = CGFloat(Int(a[3]) ?? 1800)
func col(_ hex: String) -> NSColor {
    var s = hex; if s.hasPrefix("#") { s.removeFirst() }
    let v = UInt64(s, radix: 16) ?? 0
    return NSColor(srgbRed: CGFloat((v>>16)&0xff)/255, green: CGFloat((v>>8)&0xff)/255, blue: CGFloat(v&0xff)/255, alpha: 1)
}
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(w), pixelsHigh: Int(h),
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
NSGradient(colors: [col(a[4]), col(a[5]), col(a[6])])!.draw(in: NSRect(x: 0, y: 0, width: w, height: h), angle: -45)
NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
print("wrote \(out) \(Int(w))x\(Int(h))")
