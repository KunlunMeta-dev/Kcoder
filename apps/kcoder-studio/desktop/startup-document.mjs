// This isolated page uses the same scene stylesheet and Lucide paths as Studio.
const folder = '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>';
const file = '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5M10 9H8m8 4H8m8 4H8"/>';
const chat = '<path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/><path d="M7 11h10M7 15h6M7 7h8"/>';
const plane = '<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>';
const sparkles = '<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/><path d="M20 2v4m2-2h-4"/><circle cx="4" cy="20" r="2"/>';

function icon(paths, strokeWidth = 2.2, extraAttributes = '') {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extraAttributes}>${paths}</svg>`;
}

export function startupDocument(locale, stylesheet) {
  const chinese = String(locale).toLowerCase().startsWith('zh');
  const heading = chinese ? '正在整理你的工作台' : 'Setting up your workspace';
  const description = chinese
    ? '我们在准备文件、会话和本机工作环境。马上就可以开始。'
    : 'Preparing your files, conversations and local workspace. Everything will be ready shortly.';
  const cards = [
    ['project', chinese ? '项目' : 'Project', folder],
    ['files', chinese ? '文件' : 'Files', file],
    ['chat', chinese ? '对话' : 'Chat', chat],
  ].map(([id, label, paths]) => `
    <div class="kcoder-startup-card-slot kcoder-startup-card-${id}" aria-hidden="true">
      <div class="kcoder-startup-card">
        <span class="kcoder-startup-card-icon">${icon(paths)}</span><span>${label}</span>
        ${id === 'files' ? icon(sparkles, 1.4, 'class="kcoder-startup-stars"') : ''}
      </div>
    </div>`).join('');
  const steps = [
    [folder, chinese ? '整理工作台' : 'Arranging workspace'],
    [file, chinese ? '准备文件' : 'Preparing files'],
    [chat, chinese ? '唤醒助手' : 'Starting assistant'],
  ].map(([paths, label]) => `<div class="kcoder-startup-step"><i></i>${icon(paths)}<span>${label}</span></div>`).join('');

  return `<!doctype html>
<html lang="${chinese ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="kcoder-desktop-startup" content="restricted">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>KCoder Studio</title>
  <style>
    :root {
      color-scheme: light;
      --font-ui: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
      --text-xs: 12px; --text-sm: 13px; --text-base: 14px; --text-lg: 16px;
      --text-xl: 28px; --text-2xl: 36px; --text-3xl: 48px; --text-heading-md: 20px; --text-heading-lg: 24px;
    }
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; }
    svg { display: block; }
    ${stylesheet}
  </style>
</head>
<body>
  <main class="kcoder-startup-shell" aria-busy="true">
    <header class="kcoder-startup-brand">
      <svg aria-hidden="true" viewBox="0 0 76 44" fill="none">
        <defs><linearGradient id="startup-brand" x1="8" y1="8" x2="64" y2="40" gradientUnits="userSpaceOnUse">
          <stop stop-color="#2358ff"/><stop offset="1" stop-color="#38c8f9"/>
        </linearGradient></defs>
        <path d="M8 33 25 16 39 30M31 22 46 7 68 33" stroke="url(#startup-brand)" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <span>KunlunMeta</span><small class="kcoder-startup-motto">BUILD MORE WITH AI</small>
    </header>
    <section class="kcoder-startup-content">
      <div class="kcoder-startup-scene" data-testid="kcoder-startup-scene">
        <div class="kcoder-startup-halo" aria-hidden="true"></div>
        <div class="kcoder-startup-glass-plane" aria-hidden="true"></div>
        <div class="kcoder-startup-platform" aria-hidden="true"></div>
        <i class="kcoder-startup-pearl kcoder-startup-pearl-left" aria-hidden="true"></i>
        <i class="kcoder-startup-pearl kcoder-startup-pearl-right" aria-hidden="true"></i>
        <svg class="kcoder-startup-orbit" viewBox="0 0 960 360" aria-hidden="true">
          <defs><linearGradient id="startup-orbit" x1="100" y1="100" x2="870" y2="280" gradientUnits="userSpaceOnUse">
            <stop stop-color="#51a2ff" stop-opacity=".85"/><stop offset=".35" stop-color="#d5eaff" stop-opacity=".15"/>
            <stop offset="1" stop-color="#468aff" stop-opacity=".65"/>
          </linearGradient></defs>
          <ellipse cx="500" cy="193" rx="394" ry="76" transform="rotate(-5 500 193)" fill="none" stroke="url(#startup-orbit)" stroke-width="5"/>
          <ellipse class="kcoder-startup-orbit-light" cx="500" cy="193" rx="394" ry="76" transform="rotate(-5 500 193)" fill="none" stroke="#8bbcff" stroke-width="5" pathLength="100" stroke-dasharray="8 92"/>
        </svg>
        ${cards}
        <div class="kcoder-startup-dock" role="progressbar" aria-label="${heading}">
          ${icon(plane, 2, 'data-testid="startup-plane"')}
          <div class="kcoder-startup-track"><span></span></div>
        </div>
      </div>
      <div class="kcoder-startup-wordmark" aria-label="KCoder Studio">
        <strong>
          <svg viewBox="0 0 76 80" aria-hidden="true" fill="none">
            <defs><linearGradient id="startup-wordmark" x1="12" y1="68" x2="64" y2="12" gradientUnits="userSpaceOnUse">
              <stop stop-color="#5dd2f8"/><stop offset="1" stop-color="#2376ff"/>
            </linearGradient></defs>
            <path d="M13 14V65M61 14 14 48M36 34 63 65" stroke="url(#startup-wordmark)" stroke-width="15" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span>coder</span>
        </strong>
        <span>Studio</span>
      </div>
      <h1 class="kcoder-startup-heading" aria-live="polite">${heading}</h1>
      <p class="kcoder-startup-description">${description}</p>
      <div class="kcoder-startup-steps" aria-hidden="true">${steps}</div>
    </section>
    <footer class="kcoder-startup-signature" aria-hidden="true">
      <small>KCoder Studio</small><div><span></span>KUNLUNMETA<span></span></div><small>BUILD MORE WITH AI</small>
    </footer>
  </main>
</body>
</html>`;
}
