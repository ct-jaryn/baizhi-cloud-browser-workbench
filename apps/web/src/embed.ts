/**
 * 被 baizhi-ops 以 iframe 嵌入时的身份引导。
 *
 * 壳层会带 `?baizhi_embed=1` 打开本页，并在收到 `baizhi:ready` 后回发
 * 5 分钟交接令牌。本模块只负责拿到这个令牌，换取本产品会话的逻辑在 api.ts。
 */

export function isEmbedded() {
  try {
    if (new URLSearchParams(window.location.search).get('baizhi_embed') === '1') return true;
    return window.parent !== window;
  } catch {
    return false;
  }
}

export function parentOrigin() {
  try {
    return document.referrer ? new URL(document.referrer).origin : null;
  } catch {
    return null;
  }
}

/** 向父窗口报到并等待交接令牌；失败时由调用方展示“请从工作台进入”。 */
export function requestOpsToken(timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    const origin = parentOrigin();
    const timers: number[] = [];
    let settled = false;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      for (const timer of timers) window.clearTimeout(timer);
    };
    const finish = (token: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(token);
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('统一工作台未下发身份，请从工作台重新进入。'));
    };

    function onMessage(event: MessageEvent) {
      if (event.source !== window.parent) return;
      if (origin && event.origin !== origin) return;
      const data = event.data as { type?: string; payload?: { token?: unknown } } | null;
      if (data?.type === 'baizhi:token' && typeof data.payload?.token === 'string') {
        finish(data.payload.token);
      }
    }

    window.addEventListener('message', onMessage);

    // 报到三次：父窗口的监听器、iframe onLoad 和 React 挂载顺序并不固定。
    const post = () => {
      if (settled) return;
      try {
        window.parent.postMessage({ type: 'baizhi:ready' }, origin ?? '*');
      } catch {
        // 父窗口已关闭时交给超时处理。
      }
    };
    post();
    timers.push(window.setTimeout(post, 400), window.setTimeout(post, 1200));
    timers.push(window.setTimeout(fail, timeoutMs));
  });
}
