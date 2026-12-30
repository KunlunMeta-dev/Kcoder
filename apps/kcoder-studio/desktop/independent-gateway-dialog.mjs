const zh = locale => locale?.toLowerCase().startsWith('zh');

function details(status, chinese) {
  const owner = typeof process.getuid === 'function' ? 'UID ' + process.getuid() + ' · ' : '';
  const observed = status.projects.slice(0, 6).map(id =>
    id.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 48));
  const projects = observed.length ? observed.join(', ') + (status.projects.length > observed.length ? ' …' : '')
    : (chinese ? '暂无' : 'None');
  return chinese
    ? `本机 Gateway · ${owner}PID ${status.pid} · 已观察到 ${status.turns} 个活动回合\n最近观察到的团队项目 ID（可能不全）\n${projects}`
    : `Local Gateway · ${owner}PID ${status.pid} · ${status.turns} observed active turns\nLast observed team project IDs (may be incomplete)\n${projects}`;
}

export function createBackgroundQuitCommand({ dialog, current, quit, getLocale, window }) {
  let pending = false;
  return async () => {
    const gateway = current();
    if (!gateway?.background || pending) return;
    pending = true;
    const chinese = zh(getLocale());
    try {
      const status = await gateway.background.status();
      if (gateway !== current()) return;
      const choice = await dialog.showMessageBox(window(), {
        title: 'KCoder Studio · Gateway', type: 'warning', defaultId: 0, cancelId: 0, noLink: true,
        message: chinese ? '退出桌面后保留整个本机 Gateway？' : 'Keep the entire local Gateway running after quitting?',
        detail: details(status, chinese) + '\n\n' + (chinese
          ? '此账户下已有权限、全部工作区、已启用的通道、定时任务和已授权连接继续生效。任务可能写文件、占用 CPU 和内存、消耗模型额度。时限不限制金额。\n\n无人时不自动批准。桌面管理的本地模型会停止。断网可能中断任务。休眠也计时，关机或崩溃后不会自动重启。\n\n仅本次有效。到时或原登录失效会关闭 Gateway。重新打开 Studio 可接回前台或停止并撤销。'
          : 'Existing permissions, workspaces, channels, schedules and authorized connections remain active for this account. Tasks can write files, use CPU and memory, and incur model charges. The time limit does not cap costs.\n\nApprovals stay manual. Desktop-managed models stop. Network loss may interrupt tasks. Sleep counts toward the limit. No automatic restart after shutdown or a crash.\n\nOne time only. The Gateway shuts down at the deadline or when its login expires. Reopen Studio to return to the foreground or stop and revoke.'),
        buttons: chinese ? ['取消', '退出并保留 15 分钟', '退出并保留 1 小时'] :
          ['Cancel', 'Quit and keep for 15 min', 'Quit and keep for 1 hour'],
      });
      if (gateway !== current() || ![1, 2].includes(choice.response)) return;
      await gateway.background.leave(status, choice.response === 1 ? 15 : 60);
      if (gateway === current()) quit(0);
    } catch {
      if (gateway === current()) dialog.showErrorBox('KCoder Studio', chinese
        ? '未确认后台授权。请保留窗口，核对登录和项目状态。普通退出会停止本机 Gateway。'
        : 'Background authorization was not confirmed. Keep this window open and check your login and projects. Ordinary Quit stops the Gateway.');
    } finally { pending = false; }
  };
}

export async function choosePreviousGateway({ dialog, locale, status }) {
  const chinese = zh(locale);
  const prompt = { title: 'KCoder Studio · Gateway', type: 'warning', defaultId: 0, cancelId: 0, noLink: true };
  if (status.mode === 'unknown') {
    const { response } = await dialog.showMessageBox({
      ...prompt,
      message: chinese ? '上次 Gateway 的退出结果未知' : 'The previous Gateway exit is unconfirmed',
      detail: chinese ? '可在核实旧宿主已释放锁后打开新的前台 Gateway。请先核对原项目和操作回执，避免重复提交。'
        : 'Open a fresh foreground Gateway after verifying the previous lock was released. Check original project receipts before submitting any work again.',
      buttons: chinese ? ['取消', '打开前台并核对'] : ['Cancel', 'Open to reconcile'],
    });
    return response === 1 ? 'recover' : 'cancel';
  }
  const until = new Date(status.expiresAt).toLocaleString(locale);
  const choices = ['cancel', ...(status.compatible ? ['attach'] : []), 'stop'];
  const { response } = await dialog.showMessageBox({
    ...prompt,
    message: chinese ? `已授权的本机 Gateway 运行至 ${until}` : `Local Gateway authorized until ${until}`,
    detail: details(status, chinese) + '\n\n' + (chinese
      ? (status.compatible ? '接回前台会结束本次后台授权。普通退出会关闭 Gateway。' : '程序、权限或登录设置已变化，不能接回旧宿主。') +
        '停止会撤销授权并结束该 Gateway 的全部任务和连接。会话和文件会保留。'
      : (status.compatible ? 'Returning to the foreground ends the grant. Ordinary Quit will stop this Gateway. ' : 'The program, permissions or login settings changed. Reattachment is unavailable. ') +
        'Stopping revokes the grant and ends all tasks and connections owned by this Gateway. Sessions and files are kept.'),
    buttons: chinese ? ['保持后台并退出', ...(status.compatible ? ['接回前台'] : []), '停止并撤销']
      : ['Keep running and exit', ...(status.compatible ? ['Return to foreground'] : []), 'Stop and revoke'],
  });
  return choices[response] ?? 'cancel';
}
