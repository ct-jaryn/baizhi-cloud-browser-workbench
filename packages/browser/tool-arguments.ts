import { AppError } from '../contracts/index.ts';
import { browserToolArgsValid, externalBrowserToolNames } from '../contracts/tools.ts';
import { editorFormattingSourceValid } from './editor-input.ts';
import { BrowserExpressionError, parseBrowserExpression } from './read-expression.ts';

/** Pure preflight. The browser still checks actual page state under its execution lease. */
export function validatePublicBrowserTool(name: string, args: Record<string, unknown>) {
  if (!externalBrowserToolNames.has(name)) throw new AppError('tool_not_allowed', '工具不在当前浏览器目录。');
  if (!browserToolArgsValid(name, args)) throw new AppError('invalid_args', '请按工具目录填写参数。');
  if (name === 'evaluate_js') {
    try { parseBrowserExpression(String(args.expression ?? args.script)); }
    catch (error) {
      if (!(error instanceof BrowserExpressionError)) throw error;
      throw new AppError(error.code, error.message, error.code === 'policy_denied' ? 403 : 400);
    }
  }
  if (name === 'fill_editor' && typeof args.html === 'string' && !editorFormattingSourceValid(args.html)) {
    throw new AppError('editor_html_invalid', '富文本只能包含受支持的纯格式标签。');
  }
}
