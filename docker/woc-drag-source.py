#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# WechatOnCloud —— 最小的 GTK3 拖放源：给「把视频拖进微信」提供一个可被 xdotool 拖动的窗口。
# dragon 没有进 Debian bookworm，所以在镜像里自带这个脚本（GTK3 运行时镜像本来就有）。
# 用法：woc-drag-source.py <绝对路径>
# 行为：显示一个小窗口；从窗口拖出时提供 text/uri-list；拖拽结束（无论是否被接受）即退出。
import sys
import urllib.parse

import gi

gi.require_version('Gtk', '3.0')
gi.require_version('Gdk', '3.0')
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

GLib.set_prgname('woc-drag-source')
Gdk.set_program_class('woc-drag-source')

if len(sys.argv) < 2:
    sys.stderr.write('usage: woc-drag-source.py <path>\n')
    sys.exit(2)
path = sys.argv[1]
uri = 'file://' + urllib.parse.quote(path, safe='/')

win = Gtk.Window(title='woc-drag-source')
win.set_type_hint(Gdk.WindowTypeHint.UTILITY)
win.set_skip_taskbar_hint(True)
win.set_keep_above(True)
win.set_accept_focus(False)
win.set_resizable(False)
win.set_size_request(96, 96)
win.set_default_size(96, 96)
win.move(8, 8)

box = Gtk.EventBox()
label = Gtk.Label(label='拖到微信')
box.add(label)
win.add(box)


def on_data_get(_widget, _context, data, _info, _time):
    data.set_uris([uri])


def on_drag_end(_widget, _context):
    Gtk.main_quit()


def on_destroy(_widget):
    Gtk.main_quit()


box.drag_source_set(
    Gdk.ModifierType.BUTTON1_MASK,
    [Gtk.TargetEntry.new('text/uri-list', 0, 0)],
    Gdk.DragAction.COPY | Gdk.DragAction.MOVE,
)
box.connect('drag-data-get', on_data_get)
box.connect('drag-end', on_drag_end)
win.connect('destroy', on_destroy)

# 兜底：面板异常退出时不要把这个窗口永久留在桌面上
GLib.timeout_add_seconds(60, lambda: (Gtk.main_quit(), False)[1])

win.show_all()
Gtk.main()
