// 「中控通知」的图片工具，三种用法：
// 1. 做小程序的图标（直接用中控 Mac 软件的 mac/icon.png，整理成 1024×1024 标准透明 png）：
//    make-icon app <源图标 png> <输出 png>
// 2. 做通知右边的职位头像小图：和页面上的圆形头像同一张图、同一个裁切、同样的底色，存成 256×256 透明底的圆形 png。
//    make-icon face <图片路径> <缩放%|cover> <横%> <纵%> <职位颜色 #RRGGBB> <输出 png>
// 3. 兼容旧用法：按头像库里的 face 位置裁出 AI 娘的脸做成 1024×1024 png。
//    make-icon <头像库目录> <图片文件名> <输出 png>
import AppKit

let args = CommandLine.arguments
func fail(_ reason: String) -> Never {
  FileHandle.standardError.write(Data("做图失败：\(reason)\n".utf8))
  exit(1)
}

func loadImage(_ url: URL) -> CGImage {
  guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
  else { fail("读不了 \(url.path)") }
  return image
}

let srgb = CGColorSpace(name: CGColorSpace.sRGB)!

// 左上角为原点的透明画布
func canvas(_ size: Double) -> CGContext {
  guard let ctx = CGContext(
    data: nil, width: Int(size), height: Int(size), bitsPerComponent: 8, bytesPerRow: 0, space: srgb,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { fail("建不了画布") }
  ctx.translateBy(x: 0, y: size)
  ctx.scaleBy(x: 1, y: -1)
  ctx.interpolationQuality = .high
  return ctx
}

// 在左上角为原点的画布上把图片画正（坐标翻过来了，图片要再翻一次）
func drawUpright(_ ctx: CGContext, _ image: CGImage, in dest: CGRect) {
  ctx.saveGState()
  ctx.translateBy(x: 0, y: dest.minY + dest.maxY)
  ctx.scaleBy(x: 1, y: -1)
  ctx.draw(image, in: dest)
  ctx.restoreGState()
}

func save(_ ctx: CGContext, _ output: URL) {
  guard let result = ctx.makeImage(),
    let out = CGImageDestinationCreateWithURL(output as CFURL, "public.png" as CFString, 1, nil)
  else { fail("存不了 \(output.path)") }
  CGImageDestinationAddImage(out, result, nil)
  if !CGImageDestinationFinalize(out) { fail("存不了 \(output.path)") }
}

// ---------- 职位头像小图 ----------
// 页面上的圆形头像（app/public/app.js 的 setBg）：background-size 是「缩放% auto」（相对头像宽度）或 cover，background-position 是「横% 纵%」，
// 底色是职位颜色 22% 混白（style.css 的 .av）。这里换算成原图上的正方形区域，画法一样
func makeFace(_ a: [String]) {
  guard a.count == 6, let x = Double(a[2]), let y = Double(a[3]) else {
    fail("用法：make-icon face <图片路径> <缩放%|cover> <横%> <纵%> <职位颜色 #RRGGBB> <输出 png>")
  }
  let image = loadImage(URL(fileURLWithPath: a[0]))
  let imageW = Double(image.width), imageH = Double(image.height)
  let side: Double
  if a[1] == "cover" {
    side = min(imageW, imageH)
  } else if let scale = Double(a[1]), scale > 0 {
    side = imageW / (scale / 100)
  } else {
    fail("缩放写错了：\(a[1])")
  }
  let cropLeft = (imageW - side) * x / 100
  let cropTop = (imageH - side) * y / 100

  var tint = (r: 0.482, g: 0.518, b: 0.580)  // 职位颜色写错时用的灰色（#7b8494）
  let hex = a[4].hasPrefix("#") ? String(a[4].dropFirst()) : a[4]
  if hex.count == 6, let v = UInt32(hex, radix: 16) {
    tint = (Double((v >> 16) & 0xff) / 255, Double((v >> 8) & 0xff) / 255, Double(v & 0xff) / 255)
  }
  let mix = { (c: Double) in c * 0.22 + 1 * 0.78 }

  let size = 256.0
  let ctx = canvas(size)
  let circle = CGPath(ellipseIn: CGRect(x: 0, y: 0, width: size, height: size), transform: nil)
  ctx.addPath(circle)
  ctx.clip()
  ctx.setFillColor(CGColor(srgbRed: mix(tint.r), green: mix(tint.g), blue: mix(tint.b), alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
  let k = size / side
  drawUpright(ctx, image, in: CGRect(x: -cropLeft * k, y: -cropTop * k, width: imageW * k, height: imageH * k))
  save(ctx, URL(fileURLWithPath: a[5]))
}

// ---------- 小程序的图标 ----------
func makeAppIcon(_ a: [String]) {
  guard a.count == 3 else { fail("用法：make-icon <头像库目录> <图片文件名> <输出 png>") }
  let dir = URL(fileURLWithPath: a[0])
  let name = a[1]
  let output = URL(fileURLWithPath: a[2])

  // face = [缩放%, 横%, 纵%]：页面上圆形头像用的 background-size（相对头像宽度）和 background-position
  guard let data = try? Data(contentsOf: dir.appendingPathComponent("library.json")),
    let library = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let entry = library[name] as? [String: Any],
    let face = entry["face"] as? [Double], face.count == 3
  else { fail("头像库 library.json 里没有 \(name) 的 face") }
  let image = loadImage(dir.appendingPathComponent(name))

  // 换算成原图上的正方形区域（左上角为原点）
  let imageW = Double(image.width), imageH = Double(image.height)
  let side = imageW / (face[0] / 100)
  // 图标是方块、比圆形头像多露出四个角，脸偏一点就很显眼：按图往右挪（裁切框边长的几分之几），把脸放正
  let centerFace: [String: Double] = ["ai-claude.webp": 0.07]
  let cropLeft = (imageW - side) * face[1] / 100 + side * (centerFace[name] ?? 0)
  let cropTop = (imageH - side) * face[2] / 100

  // Mac 图标的标准网格：1024 画布，中间 824 的圆角方块（连续曲率的圆角）
  let size = 1024.0, inset = 100.0, box = 824.0, radius = 185.4
  func squircle() -> CGPath {
    let path = CGMutablePath()
    let l = inset, t = inset, r = inset + box, b = inset + box
    // 一个角从边上开始，三段曲线拐到下一条边；(沿第一条边离角的距离, 沿第二条边离角的距离) × 半径
    let corner: [(Double, Double)] = [
      (1.08849323, 0), (0.86840689, 0.02491160), (0.66993427, 0.06549600),
      (0.37282640, 0.18450943), (0.18450943, 0.37282640), (0.06549600, 0.66993427),
      (0.02491160, 0.86840689), (0, 1.08849323), (0, 1.52866483),
    ]
    let corners: [(Double, Double) -> CGPoint] = [
      { a, c in CGPoint(x: r - a * radius, y: t + c * radius) },
      { a, c in CGPoint(x: r - c * radius, y: b - a * radius) },
      { a, c in CGPoint(x: l + a * radius, y: b - c * radius) },
      { a, c in CGPoint(x: l + c * radius, y: t + a * radius) },
    ]
    for (i, at) in corners.enumerated() {
      let start = at(1.52866483, 0)
      if i == 0 { path.move(to: start) } else { path.addLine(to: start) }
      for k in stride(from: 0, to: corner.count, by: 3) {
        path.addCurve(
          to: at(corner[k + 2].0, corner[k + 2].1),
          control1: at(corner[k].0, corner[k].1), control2: at(corner[k + 1].0, corner[k + 1].1))
      }
    }
    path.closeSubpath()
    return path
  }

  let ctx = canvas(size)
  let shape = squircle()

  // 轻微的投影（投影的偏移不跟着上面的翻转走，负数是往下）
  ctx.saveGState()
  ctx.setShadow(offset: CGSize(width: 0, height: -12), blur: 24, color: CGColor(gray: 0, alpha: 0.28))
  ctx.addPath(shape)
  ctx.setFillColor(CGColor(srgbRed: 0.98, green: 0.93, blue: 0.88, alpha: 1))
  ctx.fillPath()
  ctx.restoreGState()

  ctx.saveGState()
  ctx.addPath(shape)
  ctx.clip()
  // 底色：暖白到浅杏色，衬橙色头发，浅色深色通知里都干净
  let gradient = CGGradient(
    colorsSpace: srgb,
    colors: [
      CGColor(srgbRed: 1.0, green: 0.976, blue: 0.945, alpha: 1),
      CGColor(srgbRed: 0.965, green: 0.855, blue: 0.769, alpha: 1),
    ] as CFArray, locations: [0, 1])!
  ctx.drawLinearGradient(gradient, start: CGPoint(x: 0, y: inset), end: CGPoint(x: 0, y: inset + box), options: [])
  // 头像：裁出的正方形正好铺满圆角方块
  let k = box / side
  drawUpright(ctx, image, in: CGRect(x: inset - cropLeft * k, y: inset - cropTop * k, width: imageW * k, height: imageH * k))
  ctx.restoreGState()
  save(ctx, output)
}

// ---------- 小程序的图标（直接用中控 Mac 软件图标 mac/icon.png） ----------
func makeAppIconFromImage(_ a: [String]) {
  guard a.count == 2 else { fail("用法：make-icon app <源图标 png> <输出 png>") }
  let image = loadImage(URL(fileURLWithPath: a[0]))
  let size = 1024.0
  let imageW = Double(image.width), imageH = Double(image.height)
  let scale = min(size / imageW, size / imageH)
  let w = imageW * scale, h = imageH * scale
  let ctx = canvas(size)
  drawUpright(ctx, image, in: CGRect(x: (size - w) / 2, y: (size - h) / 2, width: w, height: h))
  save(ctx, URL(fileURLWithPath: a[1]))
}

if args.count > 1 && args[1] == "face" {
  makeFace(Array(args.dropFirst(2)))
} else if args.count > 1 && args[1] == "app" {
  makeAppIconFromImage(Array(args.dropFirst(2)))
} else {
  makeAppIcon(Array(args.dropFirst()))
}
