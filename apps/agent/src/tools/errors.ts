// 带错误码的工具错误：SDK 把 code 写进 action.failed，并作为失败原因交给模型（"Tool call failed: <code>"）。
// 错误码是固定的短标识，不含 URL、路径原文或凭据，可以安全地进审计、给模型看
export function toolError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}
