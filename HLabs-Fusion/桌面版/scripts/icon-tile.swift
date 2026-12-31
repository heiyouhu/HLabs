// Render the supplied mark at its native aspect ratio on a macOS icon tile.
import AppKit

let input = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2])
guard let mark = NSBitmapImageRep(data: try Data(contentsOf: input)),
      mark.bitsPerSample == 8, mark.samplesPerPixel == 4, !mark.isPlanar,
      !mark.bitmapFormat.contains(.alphaFirst), let pixels = mark.bitmapData,
      let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024,
        pixelsHigh: 1024, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
        isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
      let context = NSGraphicsContext(bitmapImageRep: bitmap) else { exit(1) }
// Use the monochrome mark as a stencil. The exported PNG has a faint
// translucent black matte even outside the symbol. Keep the tile pure white.
for y in 0..<mark.pixelsHigh {
    for x in 0..<mark.pixelsWide {
        let offset = y * mark.bytesPerRow + x * 4 + 3
        let coverage = max(0, Int(pixels[offset]) - 96)
        pixels[offset] = UInt8(coverage * 255 / (255 - 96))
    }
}
let image = NSImage(size: mark.size)
image.addRepresentation(mark)
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = context
context.imageInterpolation = .high
let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
NSBezierPath(roundedRect: tile, xRadius: 185, yRadius: 185).addClip()
NSColor.white.setFill()
tile.fill()
let scale = max(tile.width / image.size.width, tile.height / image.size.height)
let width = image.size.width * scale, height = image.size.height * scale
image.draw(in: NSRect(x: 512-width/2, y: 512-height/2, width: width, height: height))
NSGraphicsContext.restoreGraphicsState()
try bitmap.representation(using: .png, properties: [:])!.write(to: output)
