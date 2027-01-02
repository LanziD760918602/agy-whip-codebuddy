export const session = (ctx: Record<string,unknown>) => ctx["com.google.antigravity/conversationId"] ?? ctx.conversationId ?? ctx["com.google.antigravity/sessionId"] ?? ctx.sessionId;
export const autoBind = true;
export function openFile(uri:string) {return {method:"com.google.antigravity/toggle-aux-pane",params:{tabType:"fileView",uri}}}
