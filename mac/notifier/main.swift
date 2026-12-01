// 中控通知：用 AI 娘当图标发一条 Mac 通知，发完就退出。
// 用法：zhongkong-notify <标题> [正文]。由 lib/notify.mjs 启动；出错时往 stderr 写一句中文原因，退出码不为 0。
import Foundation
import UserNotifications

let args = CommandLine.arguments
// 用户点了通知，系统会不带参数打开它：什么都不用做
if args.count < 2 { exit(0) }
let title = args[1]
let body = args.count > 2 ? args[2] : ""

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

// 自己在前台时系统默认不弹横幅，这里要它照样弹
final class ShowWhileRunning: NSObject, UNUserNotificationCenterDelegate {
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list])
  }
}

let center = UNUserNotificationCenter.current()
let showWhileRunning = ShowWhileRunning()
center.delegate = showWhileRunning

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
