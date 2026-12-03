/** Choose a default only; the Host persists the first used library and never relocates existing novels. */
import path from 'node:path'

const HOME_FOLDERS = { documents: 'Documents', pictures: 'Pictures' }

/**
 * 系统的「文档」「图片」文件夹，只拿来算默认位置：Windows 可能取不到（文档挪到了已经不在的盘、OneDrive 或网络位置没接上），
 * Electron 这时直接抛错。取不到就退回用户目录下的同名文件夹（作品库自己的兜底也是这里），不让启动失败。
 * @param {{ name: 'documents' | 'pictures', getPath: (name: string) => string, home: string, platform: string, onFallback?: (error: unknown) => void }} input
 * @returns {string}
 */
export function systemFolder({ name, getPath, home, platform, onFallback = () => {} }) {
  try {
    return getPath(name)
  } catch (error) {
    onFallback(error)
    return (platform === 'win32' ? path.win32 : path.posix).join(home, HOME_FOLDERS[name])
  }
}

export function defaultLibraryLocation({ packaged, platform, executable, documents, protectedRoots = [], installed = false }) {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const directory = paths.dirname(executable)
  const protectedInstall = protectedRoots.filter(Boolean).some(root => {
    const candidate = paths.resolve(directory).toLowerCase(), base = paths.resolve(root).toLowerCase()
    return candidate === base || candidate.startsWith(base + paths.sep)
  })
  return packaged && platform === 'win32' && !protectedInstall && !installed
    ? paths.join(directory, '作品')
    : paths.join(documents, 'WriterX', '作品')
}

/**
 * 生图图库放哪（docs/hermes-image-generation-plan.md §3.1）：免安装版放安装目录下的「图库」（作品旁边，
 * 拷走整个文件夹图跟着走）；安装版（卸载会清空安装目录）、装在受保护目录、开发版放「文档\WriterX\图库」。
 * 安装目录写不进去时由调用方退回文档目录。
 * @param {{ packaged: boolean, platform: string, installRoot: string, documents: string, protectedRoots?: Array<string | undefined>, installed?: boolean }} input
 * @returns {string}
 */
export function defaultImageLibraryLocation({ packaged, platform, installRoot, documents, protectedRoots = [], installed = false }) {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const portable = defaultLibraryLocation({ packaged, platform, executable: paths.join(installRoot, 'WriterX Hermes.exe'), documents, protectedRoots, installed })
  return portable === paths.join(documents, 'WriterX', '作品') ? paths.join(documents, 'WriterX', '图库') : paths.join(installRoot, '图库')
}
