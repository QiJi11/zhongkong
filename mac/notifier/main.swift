// 中控通知：用 AI 娘当图标发一条 Mac 通知，发完就退出；用户点了通知，打开中控跳到对应的地方。
// 发：zhongkong-notify <标题> [正文] [--subtitle 小标题] [--image 职位头像小图] [--link 中控里的位置]
//     由 lib/notify.mjs 启动；出错时往 stderr 写一句中文原因，退出码不为 0。
// 点：系统会不带参数重新打开它。从通知里取出链接，打开中控：装了中控 Mac 软件就用它（zhongkong://open#<链接>），
//     没有就用浏览器开中控网页（http://127.0.0.1:<端口>/#<链接>），然后退出。
import AppKit
import Foundation
import UserNotifications

// 不带名字的是标题和正文，--subtitle、--image、--link 各跟一个值
var positional: [String] = []
var named: [String: String] = [:]
do {
  let raw = Array(CommandLine.arguments.dropFirst())
  var i = 0
  while i < raw.count {
    if ["--subtitle", "--image", "--link"].contains(raw[i]), i + 1 < raw.count {
      named[String(raw[i].dropFirst(2))] = raw[i + 1]
      i += 2
    } else {
      // 从访达、通知打开时系统可能带一个 -psn_ 开头的进程号，不算
      if !raw[i].hasPrefix("-psn_") { positional.append(raw[i]) }
      i += 1
    }
  }
}
let title = positional.first ?? ""
let body = positional.count > 1 ? positional[1] : ""

func fail(_ code: Int32, _ reason: String) -> Never {
  let time = DateFormatter()
  time.dateFormat = "yyyy-MM-dd HH:mm:ss"
  FileHandle.standardError.write(Data("\(time.string(from: Date())) 「\(title)」没发出去：\(reason)\n".utf8))
  exit(code)
}

// 到时间还没等到系统回话就放弃
func deadline(_ seconds: Double, _ reason: String) -> DispatchWorkItem {
  let item = DispatchWorkItem { fail(3, reason) }
  DispatchQueue.global().asyncAfter(deadline: .now() + seconds, execute: item)
  return item
}

// _zhongkong 在哪：小程序放在 _zhongkong/state/notifier/中控通知.app
let zkHome = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
func port() -> Int {
  if let data = try? Data(contentsOf: zkHome.appendingPathComponent("config.json")),
    let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let port = config["port"] as? Int
  {
    return port
  }
  return 7788
}

// 打开中控，link 是页面网址 # 后面那段（格式见 lib/core.mjs 的 pageLink），没有就打开首页。打开后退出
var opened = false
func openZhongkong(_ link: String?) {
  if opened { return }
  opened = true
  var allowed = CharacterSet.urlFragmentAllowed
  allowed.insert("%")  // 已经编过码的不再编一次
  let fragment = (link ?? "").addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
  let hash = fragment.isEmpty ? "" : "#" + fragment
  var target = URL(string: "http://127.0.0.1:\(port())/" + hash) ?? URL(string: "http://127.0.0.1:\(port())/")!
  // 有软件认领 zhongkong:// 网址（装了中控 Mac 软件）就交给它
  if let app = URL(string: "zhongkong://open" + hash), NSWorkspace.shared.urlForApplication(toOpen: app) != nil {
    target = app
  }
  NSWorkspace.shared.open(target, configuration: NSWorkspace.OpenConfiguration()) { _, _ in exit(0) }
  DispatchQueue.main.asyncAfter(deadline: .now() + 10) { exit(0) }
}

final class Handler: NSObject, UNUserNotificationCenterDelegate {
  // 自己在前台时系统默认不弹横幅，这里要它照样弹
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list])
  }
  // 用户点了通知
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let clicked = response.actionIdentifier == UNNotificationDefaultActionIdentifier
    let link = response.notification.request.content.userInfo["link"] as? String
    completionHandler()
    DispatchQueue.main.async {
      if clicked { openZhongkong(link) } else { exit(0) }
    }
  }
}

let center = UNUserNotificationCenter.current()
let handler = Handler()
center.delegate = handler

if positional.isEmpty {
  // 点了通知：点的是哪条，系统会通过上面的 didReceive 告诉我们。要在系统认为小程序启动好之前设好 delegate，所以用 NSApplication 跑起来等
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  // 等不到（比如直接双击打开了小程序）就打开中控首页
  DispatchQueue.main.asyncAfter(deadline: .now() + 5) { openZhongkong(nil) }
  app.run()
}

let settings = await center.notificationSettings()
switch settings.authorizationStatus {
case .denied:
  fail(2, "「中控通知」发通知的权限被关掉了。到 系统设置 → 通知 → 中控通知 里打开「允许通知」。")
case .notDetermined:
  // 第一次：系统在屏幕右上角问要不要允许。小程序一退出，这个询问就被收起并记成「不允许」，所以一直等到用户点了为止
  do {
    let granted = try await center.requestAuthorization(options: [.alert, .sound])
    if !granted { fail(2, "没有允许「中控通知」发通知。要收通知，到 系统设置 → 通知 → 中控通知 里打开「允许通知」。") }
  } catch {
    fail(4, "请求通知权限出错：\(error.localizedDescription)")
  }
default:
  break
}

let content = UNMutableNotificationContent()
content.title = title
content.body = body
if let subtitle = named["subtitle"], !subtitle.isEmpty { content.subtitle = subtitle }
if let link = named["link"], !link.isEmpty { content.userInfo = ["link": link] }
if let image = named["image"], !image.isEmpty {
  // 系统收下通知时会把附件文件挪走，所以附一份临时的副本；附不上就不附，照样发
  let copy = FileManager.default.temporaryDirectory.appendingPathComponent("zhongkong-face-\(UUID().uuidString).png")
  if (try? FileManager.default.copyItem(at: URL(fileURLWithPath: image), to: copy)) != nil,
    let attachment = try? UNNotificationAttachment(identifier: "face", url: copy, options: nil)
  {
    content.attachments = [attachment]
  }
}
let wait = deadline(10, "等了 10 秒系统还没收下这条通知。")
let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
do {
  // add 有个可以不传回调的同名写法，编译器会挑它而丢掉出错信息，所以这里自己接回调
  try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
    center.add(request) { error in
      if let error { done.resume(throwing: error) } else { done.resume() }
    }
  }
} catch {
  fail(5, "系统没收下这条通知：\(error.localizedDescription)")
}
wait.cancel()
exit(0)
