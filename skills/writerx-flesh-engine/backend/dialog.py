# -*- coding: utf-8 -*-
"""dialog.py —— 原生文件对话框子进程（pythonw 启动，绝无黑框）。
用法: pythonw dialog.py '<json>'   或   pythonw dialog.py  (从 stdin 读 json)
输入: {kind:'open'|'save'|'dir', title, filters:[{name,extensions:[...]}], multiple, defaultPath}
输出(stdout JSON): {paths:[...]} 或 {cancelled:true}
"""
import sys, os, json


def _read_opt():
    if len(sys.argv) > 1:
        return json.loads(sys.argv[1])
    return json.loads(sys.stdin.read() or '{}')


def main():
    o = _read_opt()
    kind = o.get('kind', 'open')
    import tkinter as tk
    from tkinter import filedialog
    root = tk.Tk()
    root.withdraw()
    root.attributes('-topmost', True)          # 保证框弹在窗口最前
    root.update()
    ftypes = []
    for f in (o.get('filters') or []):
        exts = f.get('extensions') or []
        if exts:
            ftypes.append((f.get('name', '文件'), [('.' + e.lstrip('.')) for e in exts]))
    ftypes.append(('所有文件', ['*.*']))
    init = o.get('defaultPath') or None
    if init and not os.path.exists(init):
        init = os.path.dirname(init) if os.path.exists(os.path.dirname(init)) else None
    paths = []
    try:
        if kind == 'dir':
            p = filedialog.askdirectory(title=o.get('title') or '选择目录', initialdir=init, must_exist=True)
            paths = [p] if p else []
        elif kind == 'save':
            p = filedialog.asksaveasfilename(title=o.get('title') or '保存文件', initialdir=init,
                                             filetypes=ftypes, defaultextension=ftypes[0][1] if ftypes else '*.*')
            paths = [p] if p else []
        else:
            if o.get('multiple'):
                ps = filedialog.askopenfilenames(title=o.get('title') or '选择文件', initialdir=init, filetypes=ftypes)
                paths = list(ps)
            else:
                p = filedialog.askopenfilename(title=o.get('title') or '选择文件', initialdir=init, filetypes=ftypes)
                paths = [p] if p else []
    finally:
        try:
            root.destroy()
        except Exception:
            pass
    out = {'paths': paths} if paths else {'cancelled': True}
    sys.stdout.write(json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
    main()
