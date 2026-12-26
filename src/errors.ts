const MAX_CHARS = 200;

/** An error as the chat shows it: the reason, without the response body behind it. */
export function shortError(message: string): string {
  const reason = message.replace(/:\s*[[{][\s\S]*$/, "").trim();
  const hint = /\b429\b/.test(reason) ? " (quota used up, try later or change the provider in Settings)" : "";
  const line = reason + hint;
  return line.length > MAX_CHARS ? `${line.slice(0, MAX_CHARS)}…` : line;
}
