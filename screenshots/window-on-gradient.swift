import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// window-on-gradient <windowPng> <outW> <outH> <c1> <c2> <c3> <widthFrac> <out>
// Composites a macOS window capture centered on a diagonal 3-stop gradient with a
// soft drop shadow (no upscaling beyond the requested width fraction). For
// frameless macOS App Store screenshots of a windowed app.
let a = CommandLine.arguments
let src = URL(fileURLWithPath: a[1])
let outW = Int(a[2])!, outH = Int(a[3])!
func col(_ s: String) -> CGColor { let r=CGFloat(Int(s.prefix(2),radix:16)!)/255, g=CGFloat(Int(s.dropFirst(2).prefix(2),radix:16)!)/255, b=CGFloat(Int(s.dropFirst(4).prefix(2),radix:16)!)/255; return CGColor(red:r,green:g,blue:b,alpha:1) }
let c1=col(a[4]), c2=col(a[5]), c3=col(a[6])
let frac = Double(a[7])!
let out = URL(fileURLWithPath: a[8])

guard let isrc = CGImageSourceCreateWithURL(src as CFURL, nil),
      let win = CGImageSourceCreateImageAtIndex(isrc, 0, nil) else { exit(2) }
let cs = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(data: nil, width: outW, height: outH, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { exit(3) }
let grad = CGGradient(colorsSpace: cs, colors: [c1,c2,c3] as CFArray, locations: [0,0.5,1])!
ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: 0), end: CGPoint(x: outW, y: outH), options: [])

let dw = Double(outW) * frac
let scale = dw / Double(win.width)
let dh = Double(win.height) * scale
let dx = (Double(outW) - dw) / 2, dy = (Double(outH) - dh) / 2
let rect = CGRect(x: dx, y: dy, width: dw, height: dh)
let radius: CGFloat = 16 * CGFloat(scale)

ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -26), blur: 70, color: CGColor(red:0,green:0,blue:0,alpha:0.55))
ctx.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil))
ctx.setFillColor(CGColor(red:0,green:0,blue:0,alpha:1)); ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil))
ctx.clip()
ctx.interpolationQuality = .high
ctx.draw(win, in: rect)
ctx.restoreGState()

guard let img = ctx.makeImage(), let dest = CGImageDestinationCreateWithURL(out as CFURL, UTType.png.identifier as CFString, 1, nil) else { exit(4) }
CGImageDestinationAddImage(dest, img, nil)
CGImageDestinationFinalize(dest)
print("\(img.width)x\(img.height)")
