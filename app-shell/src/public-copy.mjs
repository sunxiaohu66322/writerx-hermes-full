/** Keep internal identities in logs while projecting product-safe dialog text. */
export function writerxPublicDiagnostic(text) {
  return String(text)
    .replace(/@deepseek-ai\/[A-Za-z0-9._/-]+/g, 'WriterX 内置组件')
    .replace(/DeepSeek Harness/gi, 'WriterX Hermes')
    .replace(/\bdeepseek-harness\b/gi, 'WriterX Hermes')
    .replace(/\bdsh server\b/gi, 'WriterX 核心服务')
    .replace(/\bDSH_HOME\b/g, 'WriterX 数据目录')
    .replace(/\bDSH_[A-Z0-9_]+\b/g, 'WriterX 内部变量')
    .replace(/\bdsh-[a-z0-9._/-]+\b/gi, 'WriterX 内置组件')
    .replace(/\bDSH\b/g, 'WriterX')
}
