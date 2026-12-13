// Vids also renders action buttons with a stringified JavaScript function as data-generation-id.
export const VIDS_GENERATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;

// Preserve the platform's own reset label. It may omit the year and time zone.
export function quotaReview(text: string) {
  const monthly = /monthly|本月|每月/i.test(text);
  const weekly = /weekly|本周|本週/i.test(text);
  const daily = generationLimitKind(text) === 'daily';
  const reset = text.match(/\bwait until\s+([A-Za-z0-9 ,:.]{2,56}?)\s+for limits to reset/i)?.[1];
  const label = monthly ? '本月配额已满' : weekly ? '本周配额已满' : daily ? '今日配额已满'
    : VIDS_HOURLY_LIMIT_RE.test(text) ? '小时配额已满' : '短期配额受限';
  return { label, minutes: daily ? 60 : 15, reset: reset ? '，页面提示重置时间 ' + reset : '' };
}

// Shared by the installed page workers, injected CDP scripts and desktop error mapping.
export const AUTH_ERROR_RE =
  /sign\s+in\s+again|session\s+expired|not\s+signed\s+in|authentication\s+required|登录已过期|登入已過期|请重新登录|請重新登入|請重新登錄|需要重新登入|登入階段已過期/i;
export const GATE_ERROR_RE =
  /verify\s+(?:that\s+)?you\s+are\s+human|confirm\s+you(?:'|’)re\s+not\s+a\s+robot|unusual\s+(?:activity|traffic)|suspicious\s+activity|automated\s+queries|异常活动|異常活動|不尋常的活動|人机验证|人機驗證|安全验证|安全驗證/i;
export const ACCESS_DENIED_RE =
  /permission\s+denied|forbidden|access\s+denied|(?:do\s+not|don['’]t)\s+have\s+(?:access|permission)|無權限|无权限|沒有權限|没有权限|權限不足|权限不足|缺少 (?:Vids|Flow) 使用权限/i;
// A generic 'OK' or 'Continue' can confirm an action named only in the dialog body.
export const SENSITIVE_DIALOG_RE =
  /\b(?:delete|remove|discard|erase|overwrite|publish|purchase|payment|subscribe|upgrade|checkout|billing|buy|sign\s*out|log\s*out|leave\s+(?:the\s+)?page|cancel\s+plan)\b|删除|刪除|移除|丢弃|捨棄|舍弃|覆盖原|覆寫|发布到|發佈到|退出登录|退出登入|登出|购买|購買|付款|付费|付費|订阅|訂閱|升级方案|升級方案/i;
// Unknown dialogs may only be dismissed with an explicit non-affirmative control.
export const DISMISS_ONLY_RE =
  /^(?:dismiss|close|cancel|not\s+now|maybe\s+later|no\s+thanks|got\s+it|关闭|關閉|取消|以后再说|以後再說|暂不|暫不|知道了|我知道了)$/i;
export const VIDS_DAILY_LIMIT_RE =
  /vids_daily_limit|(?:reached|hit|exceeded|used up)\s+(?:(?:the|your)\s+)?(?:daily|monthly|weekly)\s+(?:limit|quota)|(?:daily|monthly|weekly)[_\s-]?(?:limit|quota)\s+(?:has been |is )?(?:reached|exceeded|exhausted)|(?:reached|exceeded).{0,16}(?:limit|quota)\s+for\s+today|try\s+again\s+tomorrow|已[达達](?:到)?(?:今日|每日|本月|本周|本週).{0,10}上限|今日生成已[满滿]|(?:今日|每日|本月|本週|本周)配[额額]已(?:[满滿]|用[尽盡完])|(?:今日|今天|每日).{0,12}(?:已[达達]|用[尽盡]).{0,8}上限/i;
export const VIDS_HOURLY_LIMIT_RE =
  /(?:reached|exceeded|hit|used up)\s+(?:(?:the|your)\s+)?hourly\s+(?:quota|limit)|hourly\s+(?:quota|limit)\s+(?:has been |is )?(?:reached|exceeded|exhausted)|(?:已[达達](?:到)?(?:每|本)小[时時].{0,10}上限|(?:每小[时時]|本小[时時]).{0,10}(?:已[达達满滿]|已用[尽盡完]))|(?:一|1)\s*小[时時](?:后重试|後重試)/i;
export const VIDS_RATE_LIMIT_RE =
  /(?:^|\bHTTP\s+|\bstatus[":\s]+|\berror\s+|\()429\b|too\s+many\s+(?:videos|requests|generations)|rate[_\s-]?limit|請求過於頻繁|请求过于频繁|(?:queue|queueing)\s+(?:is\s+)?(?:currently\s+)?full|(?:佇列|队列|排隊清單)(?:已|目前已)?[满滿]|try\s+again\s+in\s+\d+\s*(?:seconds?|minutes?)\b/i;
export const VIDS_GENERAL_LIMIT_RE =
  /quota\s+(?:exceeded|reached|exhausted)|limit\s+reached|(?:generation|video)\s+limit\s+(?:exceeded|reached)|reached\s+(?:the|your)\s+limit|resource_exhausted|已[达達](?:到)?.{0,12}上限|配[额額]已(?:用[尽盡完]|[满滿])|生成次[数數]已用完/i;
export const GENERATION_LIMIT_RE = new RegExp(
  [VIDS_DAILY_LIMIT_RE, VIDS_HOURLY_LIMIT_RE, VIDS_RATE_LIMIT_RE, VIDS_GENERAL_LIMIT_RE]
    .map(pattern => pattern.source).join('|'), 'i',
);
const VIDS_FAILURE_RE =
  /\b(?:401|403|5\d{2})\b|unauthorized|unauthenticated|policy\s+violation|violat(?:es|ed)|blocked\s+by\s+safety|unsafe\s+content|prohibited|cannot\s+generate|failed\s+to\s+generate|generation\s+failed|unable\s+to\s+generate|something\s+went\s+wrong|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|temporarily\s+unavailable|try\s+again\s+later|违反|違反|無法生成|无法生成|生成失敗|生成失败|伺服器錯誤|服务器错误/i;
export const VIDS_ALERT_ERROR_RE = new RegExp(
  [GATE_ERROR_RE, AUTH_ERROR_RE, ACCESS_DENIED_RE, GENERATION_LIMIT_RE, VIDS_FAILURE_RE]
    .map(pattern => pattern.source).join('|'), 'i',
);
export function generationLimitKind(text: string) {
  if (VIDS_DAILY_LIMIT_RE.test(text)) return 'daily';
  if (VIDS_HOURLY_LIMIT_RE.test(text)) return 'hourly';
  if (VIDS_RATE_LIMIT_RE.test(text)) return 'rate_limit';
  return VIDS_GENERAL_LIMIT_RE.test(text) ? 'hourly' : undefined;
}
