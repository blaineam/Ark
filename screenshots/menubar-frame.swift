// menubar-frame.swift — composite a menu-bar app popover onto a faux macOS
// desktop (gradient wallpaper + translucent menu bar) so screenshots read as a
// real menu-bar app. The popover card is anchored beneath a status-item icon
// in the top-right, enlarged for legibility.
//
//   swift menubar-frame.swift --card card.png --out out.png \
//       --c1 06b6d4 --c2 8b5cf6 --c3 ec4899 --icon "📊" [--cardWidth 980]
//
import AppKit

func arg(_ name: String, _ def: String) -> String {
    let a = CommandLine.arguments
    if let i = a.firstIndex(of: name), i + 1 < a.count { return a[i + 1] }
    return def
}
func nscolor(_ hex: String) -> NSColor {
    var h = hex; if h.hasPrefix("#") { h.removeFirst() }
    let v = UInt64(h, radix: 16) ?? 0
    return NSColor(srgbRed: CGFloat((v >> 16) & 0xff)/255, green: CGFloat((v >> 8) & 0xff)/255,
                   blue: CGFloat(v & 0xff)/255, alpha: 1)
}

let cardPath = arg("--card", "")
let outPath  = arg("--out", "out.png")
let c1 = nscolor(arg("--c1", "06b6d4"))
let c2 = nscolor(arg("--c2", "8b5cf6"))
let c3 = nscolor(arg("--c3", "ec4899"))
let menuTitle = arg("--app", "Blip")
let cardWidth = CGFloat(Double(arg("--cardWidth", "980")) ?? 980)

let W: CGFloat = 2880, H: CGFloat = 1800
let menuH: CGFloat = 56

guard let card = NSImage(contentsOfFile: cardPath) else {
    FileHandle.standardError.write("cannot load card \(cardPath)\n".data(using: .utf8)!); exit(1)
}
let cardAR = card.size.height / card.size.width
let cw = cardWidth, ch = cardWidth * cardAR

let img = NSImage(size: NSSize(width: W, height: H))
img.lockFocus()
let ctx = NSGraphicsContext.current!.cgContext

// 1. Diagonal 3-stop gradient wallpaper (135°: top-left -> bottom-right).
let grad = NSGradient(colors: [c1, c2, c3])!
grad.draw(in: NSRect(x: 0, y: 0, width: W, height: H), angle: -45)

// 2. Menu bar — translucent dark strip across the top.
NSColor(white: 0, alpha: 0.22).setFill()
NSRect(x: 0, y: H - menuH, width: W, height: menuH).fill()

let menuFont = NSFont.systemFont(ofSize: 22, weight: .regular)
let boldFont = NSFont.systemFont(ofSize: 22, weight: .semibold)
let white = NSColor.white
func drawText(_ s: String, _ x: CGFloat, font: NSFont = menuFont, color: NSColor = .white) -> CGFloat {
    let attr: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
    let str = NSAttributedString(string: s, attributes: attr)
    let sz = str.size()
    str.draw(at: NSPoint(x: x, y: H - menuH/2 - sz.height/2))
    return sz.width
}
func drawSymbol(_ name: String, _ x: CGFloat, size: CGFloat = 22, color: NSColor = .white) -> CGFloat {
    let cfg = NSImage.SymbolConfiguration(pointSize: size, weight: .regular)
    guard let s = NSImage(systemSymbolName: name, accessibilityDescription: nil)?
        .withSymbolConfiguration(cfg) else { return 0 }
    let tinted = NSImage(size: s.size); tinted.lockFocus()
    color.set(); s.draw(at: .zero, from: NSRect(origin: .zero, size: s.size), operation: .sourceOver, fraction: 1)
    NSRect(origin: .zero, size: s.size).fill(using: .sourceAtop); tinted.unlockFocus()
    tinted.draw(at: NSPoint(x: x, y: H - menuH/2 - s.size.height/2),
                from: NSRect(origin: .zero, size: s.size), operation: .sourceOver, fraction: 1)
    return s.size.width
}

// Left: Apple logo + app menu titles.
var lx: CGFloat = 28
lx += drawSymbol("apple.logo", lx, size: 20) + 26
lx += drawText(menuTitle, lx, font: boldFont) + 30
for t in ["File", "Edit", "View", "Window", "Help"] { lx += drawText(t, lx) + 26 }

// Right: status icons + clock, laid out right-to-left. The Blip status item is
// the anchor the popover drops from.
var rx: CGFloat = W - 36
func place(_ w: CGFloat, gap: CGFloat = 30) -> CGFloat { rx -= w; let x = rx; rx -= gap; return x }
_ = drawText("Tue  9:41 AM", place(NSAttributedString(string: "Tue  9:41 AM",
    attributes: [.font: menuFont]).size().width))
_ = drawSymbol("switch.2", place(26))
_ = drawSymbol("battery.100", place(34))
_ = drawSymbol("wifi", place(28))
_ = drawSymbol("magnifyingglass", place(24))
// Blip status item (anchor).
let anchorX = place(40)
_ = drawSymbol("gauge.with.dots.needle.50percent", anchorX, size: 24)
let anchorCenterX = anchorX + 16

// 3. Popover card anchored under the status item (right edge ~ aligned), with
//    a soft drop shadow. Clamp so it stays on-canvas.
var cardX = anchorCenterX + 40 - cw   // right-biased under the icon
cardX = min(max(cardX, 40), W - cw - 40)
let cardY = H - menuH - 24 - ch

ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -26), blur: 70, color: NSColor(white: 0, alpha: 0.5).cgColor)
let radius: CGFloat = 22
let cardRect = NSRect(x: cardX, y: cardY, width: cw, height: ch)
let path = NSBezierPath(roundedRect: cardRect, xRadius: radius, yRadius: radius)
NSColor(white: 0.13, alpha: 1).setFill(); path.fill()
ctx.restoreGState()

// Clip to rounded rect and draw the card image.
ctx.saveGState()
path.addClip()
card.draw(in: cardRect, from: NSRect(origin: .zero, size: card.size), operation: .sourceOver, fraction: 1)
ctx.restoreGState()

img.unlockFocus()

guard let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
      let png = rep.representation(using: .png, properties: [:]) else {
    FileHandle.standardError.write("encode failed\n".data(using: .utf8)!); exit(1)
}
try! png.write(to: URL(fileURLWithPath: outPath))
print("wrote \(outPath)")
