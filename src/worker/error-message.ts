/** 投げられた値を、失敗の文として読める文字列にする */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
