# WorkBuddy 手工交接（可选）

这不是新的自动模型引擎。中控不启动 WorkBuddy、不发送消息、不连账号、不读桌面对话，也不调用 CodeBuddy CLI。工单存在不代表已派，人工记录不代表服务端已接单，`completed` 也只是回执报告的结果，不代表独立验收。用法可见 `zk workbuddy help`。

在自己拥有的、非共享的本机目录中新建一份任务 Markdown。用有本地硬链接支持的文件系统（Windows 例如 NTFS）。Windows 未装命令别名时可改用 `node lib/zk.mjs workbuddy …`。不要把密钥、个人数据、账号口令或自动付款指令放进测试工单。

1. `zk workbuddy prepare ./handoffs sample ./prompt.md`。先手工创建 `./handoffs`。这只写 `sample/task.md` 和哈希登记；同一工单、同一输入可重读，不允许替换。
2. 人工检查实际 WorkBuddy 窗口、账号权限及当前模型界面确实显示 `0.00x`，并确保范围已获授权，再运行 `zk workbuddy claim ./handoffs sample 0.00x --approved`。这只记操作者显式确认已有人工授权和本机占单；工具并不能证明实际授权来源、验证或锁住厂商价格；不符合则不要派发。如果不能保证免费，不发送。
3. 占单后，操作者把任务号 `sample/a1` 和 `task.md` 通过 WorkBuddy 官方界面手工提交一次。看见原会话明确显示这一单已提交，才运行 `zk workbuddy observe ./handoffs sample`。如果窗口卡住、额度变化或提交不明，保留 `claimed_unknown_no_resend`，回看原会话，不再次占单，不新建变相重派的同一任务。
4. 人工核原会话并保存结果后，执行 `zk workbuddy record ./handoffs sample completed ./reply.md`（或 `blocked`／`failed`）。操作者须亲自核对原会话及回执来源，并核对任务号；程序只绑定本机工单号、尝试和所选文件的哈希，不会认证 WorkBuddy 回执正文的来源；先写回执内容、最后写 `reply.done`。它只进入 `local_receipt_needs_review`。另行检查结果、权限或业务证据后才可验收。
5. `zk workbuddy status ./handoffs sample` 只读状态。回执内容改变会报告待复查，不重派；同一工单只允许一个 `a1`。只用自己的可信本机目录，不能将它当作多租户安全边界。

用这个办法不需要装新工具，也不会自动启用定时任务或备用模型。[腾讯 CodeBuddy CLI 无头模式](https://www.codebuddy.cn/docs/cli/headless) 是另一个入口；其安装、个人账户权限及运行费用不能由本手工适配器推断。
