// popover-frame.swift — place a REAL captured menu-bar popover (with its native
// arrow + vibrancy) on a gradient desktop. No drawn chrome; the popover's own
// arrow reads as a menu-bar dropdown.
//   swift popover-frame.swift --card pop.png --out out.png --c1 .. --c2 .. --c3 .. [--cardWidth 1000] [--topGap 70]
import AppKit
func arg(_ n: String, _ d: String) -> String {
    let a = CommandLine.arguments; if let i = a.firstIndex(of: n), i+1 < a.count { return a[i+1] }; return d
}
func col(_ h: String) -> NSColor { var s=h; if s.hasPrefix("#"){s.removeFirst()}; let v=UInt64(s,radix:16) ?? 0
    return NSColor(srgbRed:CGFloat((v>>16)&0xff)/255,green:CGFloat((v>>8)&0xff)/255,blue:CGFloat(v&0xff)/255,alpha:1) }

let W:CGFloat=2880, H:CGFloat=1800
let card = NSImage(contentsOfFile: arg("--card",""))!
let cw = CGFloat(Double(arg("--cardWidth","1040")) ?? 1040)
let ch = cw * (card.size.height/card.size.width)
let topGap = CGFloat(Double(arg("--topGap","90")) ?? 90)

let rep = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:Int(W),pixelsHigh:Int(H),bitsPerSample:8,
  samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
NSGraphicsContext.saveGraphicsState()
let gctx = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.current = gctx
let ctx = gctx.cgContext

NSGradient(colors:[col(arg("--c1","06b6d4")),col(arg("--c2","8b5cf6")),col(arg("--c3","ec4899"))])!
  .draw(in: NSRect(x:0,y:0,width:W,height:H), angle:-45)

// Thin translucent menu-bar line at the very top so the arrow has something to
// point at — drawn from the real system accent, not faked icons.
NSColor(white: 1, alpha: 0.10).setFill()
NSRect(x:0, y:H-8, width:W, height:8).fill()

let cardX = (W-cw)/2
let cardY = H - topGap - ch    // anchored near the top, arrow up
ctx.saveGState()
ctx.setShadow(offset: CGSize(width:0,height:-30), blur:80, color: NSColor(white:0,alpha:0.55).cgColor)
card.draw(in: NSRect(x:cardX,y:cardY,width:cw,height:ch), from: NSRect(origin:.zero,size:card.size),
          operation:.sourceOver, fraction:1)
ctx.restoreGState()

NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using:.png, properties:[:])!.write(to: URL(fileURLWithPath: arg("--out","out.png")))
print("wrote \(arg("--out","out.png"))")
