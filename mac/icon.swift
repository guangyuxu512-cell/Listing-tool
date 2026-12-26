import AppKit
let folder = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let icon = NSImage(size:NSSize(width:1024,height:1024))
icon.lockFocus()
let tile = NSBezierPath(roundedRect:NSRect(x:84,y:84,width:856,height:856),xRadius:189,yRadius:189)
NSGraphicsContext.saveGraphicsState()
let shadow=NSShadow()
shadow.shadowColor=NSColor(calibratedWhite:0,alpha:0.23)
shadow.shadowBlurRadius=23
shadow.shadowOffset=NSSize(width:0,height:-13)
shadow.set()
NSColor.black.setFill()
tile.fill()
NSGraphicsContext.restoreGraphicsState()
func color(_ r:Double,_ g:Double,_ b:Double)->NSColor {
  NSColor(srgbRed:r/255,green:g/255,blue:b/255,alpha:1)
}
NSGradient(starting:color(16,151,125),ending:color(11,53,60))!.draw(in:tile,angle:-75)
func shape(_ points:[(Int,Int)],_ ink:NSColor, _ stroke:Double=0) {
  let p=NSBezierPath()
  p.move(to:NSPoint(x:points[0].0,y:points[0].1))
  for v in points.dropFirst(){p.line(to:NSPoint(x:v.0,y:v.1))}
  p.lineCapStyle = .round;p.lineJoinStyle = .round
  if stroke>0 {p.lineWidth=stroke;ink.setStroke();p.stroke()}
  else {p.close();ink.setFill();p.fill()}
}
let mint=color(129,243,194)
shape([(235,544),(488,428),(488,201),(235,329)],.white)
shape([(536,428),(789,544),(789,329),(536,201)],mint)
shape([(230,594),(365,656),(365,599),(329,583),(512,501),(695,583),(659,599),(659,656),(794,594),(512,463)],color(213,252,240))
shape([(512,609),(512,810)],.white,61)
shape([(394,702),(512,820),(630,702)],.white,61)
icon.unlockFocus()
let rep=NSBitmapImageRep(data:icon.tiffRepresentation!)!
for size in [16,32,128,256,512] {
  for scale in [1,2] {
    let n=size*scale
    let data=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:n,pixelsHigh:n,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current=NSGraphicsContext(bitmapImageRep:data)
    NSGraphicsContext.current?.imageInterpolation = .high
    rep.draw(in:NSRect(x:0,y:0,width:n,height:n))
    NSGraphicsContext.restoreGraphicsState()
    let name="icon_\(size)x\(size)"+(scale==2 ? "@2x":"")+".png"
    try data.representation(using:.png,properties:[:])!.write(to:folder.appendingPathComponent(name))
  }
}
