import AppKit

let arguments = CommandLine.arguments
guard arguments.count == 6, let width = Int(arguments[3]), let height = Int(arguments[4]),
      let iconY = Double(arguments[5]), width > 0, height > 0 else {
    fatalError("Usage: dmg-background.swift <output.png> <app name> <width> <height> <icon y>")
}

let size = CGSize(width: width, height: height)
let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!

func color(_ rgb: UInt32, alpha: CGFloat = 1) -> CGColor {
    CGColor(
        srgbRed: CGFloat((rgb >> 16) & 0xff) / 255,
        green: CGFloat((rgb >> 8) & 0xff) / 255,
        blue: CGFloat(rgb & 0xff) / 255,
        alpha: alpha
    )
}

func wash(_ rgb: UInt32, alpha: CGFloat, at center: CGPoint, radius: CGFloat, in context: CGContext) {
    let colors = [color(rgb, alpha: alpha), color(rgb, alpha: alpha * 0.45), color(rgb, alpha: 0)]
    let gradient = CGGradient(colorsSpace: colorSpace, colors: colors as CFArray, locations: [0, 0.55, 1])!
    context.drawRadialGradient(gradient, startCenter: center, startRadius: 0,
                               endCenter: center, endRadius: radius, options: [])
}

func instruction(name: String, fontSize: CGFloat) -> NSAttributedString {
    let label = NSMutableAttributedString(string: "")
    for (text, highlighted) in [("To install, drag ", false), (name, true),
                                (" to ", false), ("Applications", true)] {
        label.append(NSAttributedString(string: text, attributes: [
            .font: NSFont.systemFont(ofSize: fontSize, weight: highlighted ? .semibold : .regular),
            .foregroundColor: NSColor(cgColor: color(highlighted ? 0x17263a : 0x4b596b))!,
        ]))
    }
    return label
}

func render(scale: Int) -> NSBitmapImageRep {
    let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: width * scale, pixelsHigh: height * scale,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
        bytesPerRow: 0, bitsPerPixel: 0
    )!
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    let graphics = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.current = graphics
    let context = graphics.cgContext
    context.scaleBy(x: CGFloat(scale), y: CGFloat(scale))

    let base = CGGradient(colorsSpace: colorSpace, colors: [color(0xf7f9fc), color(0xe8eff8)] as CFArray,
                          locations: nil)!
    context.drawLinearGradient(base, start: CGPoint(x: 0, y: size.height), end: .zero, options: [])
    wash(0xc6e6f3, alpha: 0.92, at: CGPoint(x: 0, y: size.height - 22), radius: 240, in: context)
    wash(0xdcd0f2, alpha: 0.88, at: CGPoint(x: size.width - 15, y: size.height + 10), radius: 265, in: context)
    wash(0xc2d9f1, alpha: 0.85, at: CGPoint(x: size.width * 0.28, y: -24), radius: 215, in: context)
    wash(0xc3e4e9, alpha: 0.68, at: CGPoint(x: size.width - 10, y: -12), radius: 230, in: context)
    wash(0xffffff, alpha: 0.98, at: CGPoint(x: size.width / 2, y: size.height * 0.55), radius: 290, in: context)

    let x = size.width / 2
    let y = size.height - iconY
    let chevronColors: [UInt32] = [0xc4c4c4, 0x808080, 0x000000]
    context.setLineWidth(3.75)
    context.setLineCap(.round)
    context.setLineJoin(.round)
    for (index, shade) in chevronColors.enumerated() {
        let center = x + CGFloat(index - 1) * 16.25
        context.setStrokeColor(color(shade))
        context.move(to: CGPoint(x: center - 3.5, y: y + 10))
        context.addLine(to: CGPoint(x: center + 3.5, y: y))
        context.addLine(to: CGPoint(x: center - 3.5, y: y - 10))
        context.strokePath()
    }

    let name = arguments[2]
    var label = instruction(name: name, fontSize: 18)
    let availableWidth = size.width - 60
    if label.size().width > availableWidth {
        label = instruction(name: name, fontSize: 18 * availableWidth / label.size().width)
    }
    label.draw(at: CGPoint(x: (size.width - label.size().width) / 2, y: size.height - 62))

    bitmap.size = size
    return bitmap
}

let artwork = render(scale: 2).representation(using: .png, properties: [:])!
try artwork.write(to: URL(fileURLWithPath: arguments[1]), options: .atomic)
