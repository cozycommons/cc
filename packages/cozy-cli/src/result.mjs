export const EXIT = {PASS: 0, FAIL: 1, INVALID: 2, INCONCLUSIVE: 3, AUTH_ERROR: 4};

export class CliError extends Error {
  constructor(verdict, message, {hint, data, retryable = false} = {}) {
    super(message);
    this.verdict = verdict;
    this.hint = hint;
    this.data = data;
    this.retryable = retryable;
  }
}

// Sign-in links, tickets and keys can sit in any URL or message a page or a child process gives back.
export const redactCliTokens = text => String(text ?? '').replace(/czc_[\w-]{7,}/g, '…');
export const redact = text => redactCliTokens(text)
  .replace(/\bhttps?:\/\/[^\s"'<>)\]}]+/gi, (url) => {
    try {
      const {origin, pathname} = new URL(url);
      return origin + pathname.split('/').map((part) => (/[^/]{25,}|\./.test(part) && !/\.(m?js|css|html|json|mp3|svg|png)$/.test(part) ? '…' : part)).join('/');
    } catch {
      return '…';
    }
  })
  .replace(/\b(?:gh[pousr]_|github_pat_|cct_|pt1\.|eyJ|wl\.|wp\.|sb_secret_)[\w.~+/=-]+/g, '…')
  .replace(/\b(token|key|code|secret|password|authorization|bearer)\b(["']?\s*[=:]\s*["']?|\s+)[\w.~+/=-]{12,}/gi, '$1$2…')
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '…');
