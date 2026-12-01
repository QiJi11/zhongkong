// 给「中控通知」做图标：按头像库里的 face 位置裁出 AI 娘的脸，画在 Mac 标准的圆角方块底色上，存成 1024×1024 的 png。
// 用法：make-icon <头像库目录> <图片文件名> <输出 png>
import AppKit

let args = CommandLine.arguments
func fail(_ reason: String) -> Never {
  FileHandle.standardError.write(Data("做图标失败：\(reason)\n".utf8))
  exit(1)
}
guard args.count == 4 else { fail("用法：make-icon <头像库目录> <图片文件名> <输出 png>") }
let dir = URL(fileURLWithPath: args[1])
let name = args[2]
let output = URL(fileURLWithPath: args[3])

// face = [缩放%, 横%, 纵%]：页面上圆形头像用的 background-size（相对头像宽度）和 background-position
guard let data = try? Data(contentsOf: dir.appendingPathComponent("library.json")),
  let library = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
  let entry = library[name] as? [String: Any],
  let face = entry["face"] as? [Double], face.count == 3
else { fail("头像库 library.json 里没有 \(name) 的 face") }
guard let source = CGImageSourceCreateWithURL(dir.appendingPathComponent(name) as CFURL, nil),
  let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
else { fail("读不了 \(name)") }

// 换算成原图上的正方形区域（左上角为原点）
let imageW = Double(image.width), imageH = Double(image.height)
let side = imageW / (face[0] / 100)
// 图标是方块、比圆形头像多露出四个角，脸偏一点就很显眼：按图往右挪（裁切框边长的几分之几），把脸放正
let centerFace: [String: Double] = ["ai-claude.webp": 0.07]
let cropLeft = (imageW - side) * face[1] / 100 + side * (centerFace[name] ?? 0)
let cropTop = (imageH - side) * face[2] / 100

// Mac 图标的标准网格：1024 画布，中间 824 的圆角方块（连续曲率的圆角）
let canvas = 1024.0, inset = 100.0, box = 824.0, radius = 185.4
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

let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
guard let ctx = CGContext(
  data: nil, width: Int(canvas), height: Int(canvas), bitsPerComponent: 8, bytesPerRow: 0, space: srgb,
  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
else { fail("建不了画布") }
// 换成左上角为原点，和上面的坐标一致
ctx.translateBy(x: 0, y: canvas)
ctx.scaleBy(x: 1, y: -1)
ctx.interpolationQuality = .high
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
let dest = CGRect(x: inset - cropLeft * k, y: inset - cropTop * k, width: imageW * k, height: imageH * k)
// 坐标翻过来了，图片要再翻一次才是正的
ctx.translateBy(x: 0, y: dest.minY + dest.maxY)
ctx.scaleBy(x: 1, y: -1)
ctx.draw(image, in: dest)
ctx.restoreGState()

guard let result = ctx.makeImage(),
  let out = CGImageDestinationCreateWithURL(output as CFURL, "public.png" as CFString, 1, nil)
else { fail("存不了 \(output.path)") }
CGImageDestinationAddImage(out, result, nil)
if !CGImageDestinationFinalize(out) { fail("存不了 \(output.path)") }
