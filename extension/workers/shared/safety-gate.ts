/**
 * Shared safety-gate, TreeWalker body scanner, and dialog action guardrails
 * for Flow & Vids MV3 ISOLATED-world workers.
 * CRITICAL: Zero `document`/`window`/`MutationObserver`/`setInterval` at top-level evaluation.
 */
import { isVisibleElement, makeCodedError, queryAllSafe } from './dom-runtime.js';

export const SKIP_BODY_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'FLOW-ERROR-TILE',
  'FLOW-VIDEO-TILE',
  'FLOW-GRID-TILE-CONTAINER',
]);

export const STRIP_LEGAL_FOOTER_RE =
  /(?:this\s+site\s+is\s+protected\s+by\s+recaptcha|protected\s+by\s+recaptcha|本网站受\s*recaptcha\s*保护|本網站受\s*recaptcha\s*保護)[^\n。.]*/gi;

export const GATE_ERROR_RE =
  /verify\s+you\s+are\s+human|confirm\s+you(?:'|’)re\s+not\s+a\s+robot|unusual\s+activity|unusual\s+traffic|suspicious\s+activity|automated\s+queries|异常活动|異常活動|不尋常的活動|人机验证|人機驗證|安全验证|安全驗證/i;

export const AUTH_ERROR_RE =
  /sign\s+in\s+again|session\s+expired|not\s+signed\s+in|authentication\s+required|登录已过期|登入已過期|请重新登录|請重新登入/i;

export const DESTRUCTIVE_ACTION_RE =
  /(?:delete|remove|discard|erase|sign\s*out|log\s*out|logout|upgrade|subscribe|purchase|buy\s+credits|billing|payment|leave\s+page|cancel\s+plan|claim(?:\s+offer)?|view\s+all\s+changelogs|查看所有變更記錄|查看所有变更记录|兑换|領取|领取|删除|刪除|移除|丢弃|捨棄|退出登录|退出登入|登出|升级|升級|购买|購買|订阅|訂閱|付款|付费)/i;

export const SAFE_DIALOG_BUTTON_RE =
  /^(?:got\s*it|ok|okay|continue(?:\s+to\s+upload)?|dismiss|close|accept(?:\s+all|\s*(?:&|and)\s*continue)?|i\s+agree(?:[，,]?\s*(?:do\s+not|don't)\s*show\s*again|\s*(?:&|and)\s*continue)?|agree(?:\s*(?:&|and)\s*continue)?|allow(?:\s+all)?|confirm(?:\s*(?:&|and)\s*continue)?|done|next|skip(?:\s+tour)?|not\s+now|maybe\s+later|no\s+thanks|start\s+creating|try\s+it(?:\s+now)?|get\s+started|understand|i\s+understand|开始使用|開始使用|立即开始|立即開始|进入|進入|继续使用|繼續使用|下一步|我同意(?:[，,]\s*(?:不再显示|不再顯示|不要再显示|不要再顯示))?|同意(?:并继续|並繼續|并上传|並上傳)?|接受(?:并继续|並繼續)?|全部接受|允许|允許|确定|確定|确认(?:并继续|確認並繼續)?|完成|关闭|關閉|跳过(?:引导|導覽)?|跳過(?:導覽|引导)?|以后再说|以後再說|暂不|暫不|不用了|开始创作|開始創作|知道了|我知道了|好的|明白|继续|繼續|立即体验|立即體驗)$/i;

export const CROP_DIALOG_BUTTON_RE =
  /^(?:crop\s*(?:and|&)\s*save|save|apply|confirm(?:\s*(?:&|and)\s*continue)?|done|ok|裁切并保存|裁切並儲存|裁剪并保存|裁剪並儲存|保存|儲存|应用|套用|确认|確認|完成)$/i;

export const BANNER_HINT_RE =
  /(?:cookie|cookies|privacy|consent|welcome|what's\s+new|new\s+feature|changelog|introduc|tutorial|walkthrough|tip|notice|disclaimer|experimental|terms|policy|agreement|promo|survey|retention|expire|隐私|隱私|条款|條款|协议|協議|新功能|欢迎|歡迎|提示|了解|同意|實驗性|更新|日志|日誌)/i;

export const SAFE_CLOSE_ARIA_RE = /(?:close|dismiss|关闭|關閉)/i;

export const CONSENT_CHECKBOX_RE =
  /(?:agree|terms|policy|understand|consent|accept|rights|permission|own|upload|likeness|image|media|guideline|同意|条款|條款|协议|協議|授权|授權|权限|權限|权利|權利|上传|上傳|图片|圖片|知悉|明白|规范|規範)/i;

export const MARKETING_CHECKBOX_RE =
  /(?:marketing|promotional|newsletter|research|survey|email\s+updates|营销|行銷|推广|推廣|邮件|郵件|调研|調研|问卷|問卷)/i;

export function stripLegalFooterText(raw: string): string {
  return String(raw || '').replace(STRIP_LEGAL_FOOTER_RE, ' ');
}

export function hasActiveCaptchaChallengeFrame(): boolean {
  const frames = queryAllSafe(
    document,
    'iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"], iframe[src*="hcaptcha.com"]',
  );
  return frames.some((fr) => {
    if (!isVisibleElement(fr)) return false;
    const r = fr.getBoundingClientRect();
    return r.width > 120 && r.height > 120;
  });
}

export function readNonGridBodyText(maxChars = 4000): string {
  const body = document.body;
  if (!body) return '';
  const chunks: string[] = [];
  let totalChars = 0;

  const pushText = (raw: string | null | undefined) => {
    if (!raw || totalChars >= maxChars) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    chunks.push(trimmed);
    totalChars += trimmed.length + 1;
  };

  if (typeof document.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
    const walker = document.createTreeWalker(
      body,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node: Node): number {
          if (node.nodeType === 1) {
            const tag = String((node as Element).tagName || '').toUpperCase();
            return SKIP_BODY_TAGS.has(tag) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
          }
          return node.nodeType === 3 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
      },
    );
    let current: Node | null;
    while (totalChars < maxChars && (current = walker.nextNode()) !== null) {
      if (current.nodeType === 3) {
        pushText(current.nodeValue);
      }
    }
  } else {
    const visit = (node: Node) => {
      if (totalChars >= maxChars) return;
      if (node.nodeType === 1) {
        const tag = String((node as Element).tagName || '').toUpperCase();
        if (SKIP_BODY_TAGS.has(tag)) return;
      } else if (node.nodeType === 3) {
        pushText(node.nodeValue);
        return;
      }
      const children = node.childNodes;
      if (children && children.length > 0) {
        for (let i = 0; i < children.length && totalChars < maxChars; i++) {
          const child = children[i];
          if (child) visit(child);
        }
        return;
      }
      const fallbackText =
        typeof (node as HTMLElement).innerText === 'string'
          ? (node as HTMLElement).innerText
          : node.textContent;
      if (typeof fallbackText === 'string') {
        pushText(fallbackText);
      }
    };
    visit(body);
  }

  return stripLegalFooterText(chunks.join(' ').slice(0, maxChars));
}

export function detectAuthOrVerificationGate(options?: {
  useNonGridBodyText?: boolean;
  verificationMessage?: string;
  loginMessage?: string;
}): void {
  const href = String(location.href || '').toLowerCase();
  const title = stripLegalFooterText(String(document.title || '')).toLowerCase();
  const bodyText = options?.useNonGridBodyText
    ? readNonGridBodyText(4000)
    : stripLegalFooterText(String(document.body?.innerText || '').slice(0, 4000));

  let hasGateDialog = false;
  const dialogs = queryAllSafe(
    document,
    '[role="dialog"], [role="alertdialog"], mat-dialog-container, .mat-mdc-dialog-container, dialog[open], .modal-dialog',
  );
  for (const dlg of dialogs) {
    if (!isVisibleElement(dlg)) continue;
    const dlgTxt = stripLegalFooterText(String(dlg.textContent || '').slice(0, 2000));
    if (GATE_ERROR_RE.test(dlgTxt)) {
      hasGateDialog = true;
      break;
    }
  }

  if (
    /\/sorry\/index|\/checkpoint|\/challenge\//i.test(href) ||
    hasActiveCaptchaChallengeFrame() ||
    hasGateDialog ||
    GATE_ERROR_RE.test(`${title}\n${bodyText}`)
  ) {
    throw makeCodedError(
      'VERIFICATION_REQUIRED',
      options?.verificationMessage ?? '触发安全验证或异常活动检测，请在浏览器中手动处理',
    );
  }

  if (
    href.includes('accounts.google.com') &&
    /(?:signin|servicelogin|interactivelogin|chooser|accountchooser)/i.test(href)
  ) {
    throw makeCodedError(
      'LOGIN_REQUIRED',
      options?.loginMessage ?? 'Google 账号未登录，请先在浏览器窗口完成登录',
    );
  }
}
