// These functions run inside the platform's own page through DevTools.
export function loginPageState() {
  if (location.origin !== 'https://account.scm121.com') return {kind:'other'};
  const username = document.querySelector('#username');
  const password = document.querySelector('#password');
  const form = username?.closest('form');
  const submit = form?.querySelector('button[type="submit"]');
  if (!username || !password || !form || !submit || !form.contains(password)) return {kind:'loading'};
  const notices=[...document.querySelectorAll('.ant-message-notice-content,.ant-form-item-explain,.ant-alert-message')]
    .map(node=>node.innerText||node.textContent||'').join(' ');
  const text = ((form.innerText || '')+' '+notices).replace(/\s+/g,' ');
  const submitting=!!(submit.disabled || submit.classList.contains('ant-btn-loading'));
  if (/账[户号]已(?:被)?锁定/.test(text)) return {kind:'rejected',reason:'locked',submitting};
  if (/(?:账[户号]|用户名)不存在/.test(text)) return {kind:'rejected',reason:'account',submitting};
  if (/密码(?:输入)?(?:错误|不正确|有误)/.test(text.replace(/\s/g,''))) return {kind:'rejected',reason:'password',submitting};
  if (/登录失败/.test(text)) return {kind:'rejected',reason:'unknown',submitting};
  return {kind:'form',submitting};
}

export function submitLoginForm(input) {
  if (location.origin !== 'https://account.scm121.com') return 'page_changed';
  const username = document.querySelector('#username');
  const password = document.querySelector('#password');
  const form = username?.closest('form');
  const submit = form?.querySelector('button[type="submit"]');
  if (!username || !password || !form || !submit || !form.contains(password)) return 'page_changed';
  const popup=document.querySelector('#aliyunCaptcha-window-popup');
  const bounds=popup?.getBoundingClientRect();
  if((bounds&&bounds.width>1&&bounds.height>1&&getComputedStyle(popup).display!=='none'&&
      getComputedStyle(popup).visibility!=='hidden')||submit.disabled||submit.classList.contains('ant-btn-loading'))
    return 'verification_active';
  const checks = [...form.querySelectorAll('input[type="checkbox"]')];
  if (checks.length > 1) return 'agreement_unknown';
  if (checks.length === 1 && !checks[0].checked) {
    if (!input.agreed) return 'agreement_required';
    checks[0].click();
    if (!checks[0].checked) return 'agreement_required';
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
  for (const [element,value] of [[username,input.username],[password,input.password]]) {
    setter.call(element,value);
    element.dispatchEvent(new Event('input',{bubbles:true}));
    element.dispatchEvent(new Event('change',{bubbles:true}));
  }
  submit.click();
  return 'submitted';
}
