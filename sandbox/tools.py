#!/usr/bin/env python3
"""沙箱工作区的小工具，只用标准库，装在容器的 /opt/chatbot/tools.py。

路径一律按 /home/agent/workspace 解析。落在工作区里的绝对路径会去掉工作区
前缀；其他绝对路径也当成相对工作区根目录。`..` 不能越过根目录。环境变量
CHATBOT_SANDBOX_WORKSPACE 只给单元测试用，容器里不设置。

子命令：
  cat --path P
      原样输出文件内容。
  read --path P [--offset N] [--limit N]
      输出第 offset 行到第 offset+limit-1 行的原始字节，offset 从 1 开始，
      默认 1 和 2000，一次最多 1 MiB（超出时从中间截断到 1 MiB）。
  write --path P
      从 stdin 读内容，新建或覆盖文件；父目录不存在时自动创建。
  list [--path P] [--depth N] [--since MS]
      输出 JSON 数组：{"path","size","mtime"}，只列普通文件，按 path 排序。
      path 默认工作区根目录；是文件时只列它自己；是目录时 depth 层以内
      （depth 默认 3，0 表示只列该目录下的文件）。符号链接不列，
      符号链接目录下的内容也不列。mtime 是毫秒时间戳。
      给了 --since 时只列 mtime >= since 的文件，不限层数，
      并且不列 uploads/ 下的任何东西。

退出码：0 成功；2 用法错误（包括空路径和含 NUL 的路径）；3 不存在；
4 没有权限（包括往只读的 uploads/ 写）；1 其他错误。
出错时 stderr 只写一行说明。
"""

import argparse
import json
import os
import shutil
import stat
import sys

WORKSPACE = os.path.normpath(
    os.environ.get("CHATBOT_SANDBOX_WORKSPACE") or "/home/agent/workspace"
)
READ_MAX_BYTES = 1024 * 1024
DEFAULT_DEPTH = 3
DEFAULT_OFFSET = 1
DEFAULT_LIMIT = 2000


class ToolError(Exception):
    """带退出码的失败，main 统一转成一行 stderr 和退出码。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class UsageParser(argparse.ArgumentParser):
    """argparse 默认打两段 usage；这里只要一行。"""

    def error(self, message):
        raise ToolError(2, message)


def one_line(message):
    return " ".join(str(message).splitlines())


def resolve(input_path):
    """把用户给的路径解析成容器里的绝对路径，越界算用法错误。"""
    if input_path is None or input_path == "":
        raise ToolError(2, "path 不能为空")
    if "\x00" in input_path:
        raise ToolError(2, "path 不能包含 NUL")
    if input_path == WORKSPACE or input_path == WORKSPACE + "/":
        return WORKSPACE
    prefix = WORKSPACE + "/"
    if input_path.startswith(prefix):
        # 模型从 pwd/list 里看到的绝对路径，直接对应到工作区里。
        relative = input_path[len(prefix):]
    else:
        relative = input_path
        # 其他绝对路径按工作区根目录解析，避免模型碰容器里的其他位置。
        while relative.startswith("/"):
            relative = relative[1:]
    normalized = os.path.normpath(relative)
    if normalized == ".." or normalized.startswith("../"):
        raise ToolError(2, "path 不能越过工作区根目录")
    if normalized == ".":
        return WORKSPACE
    return os.path.join(WORKSPACE, normalized)


def fail_from_oserror(error):
    if isinstance(error, ToolError):
        raise error
    if isinstance(error, (FileNotFoundError, NotADirectoryError)):
        raise ToolError(3, error.strerror or "文件不存在") from None
    if isinstance(error, PermissionError):
        raise ToolError(4, error.strerror or "没有权限") from None
    if isinstance(error, OSError) and error.errno == 30:  # EROFS
        raise ToolError(4, error.strerror or "只读文件系统") from None
    raise ToolError(1, one_line(error)) from None


def workspace_relative(abs_path):
    relative = os.path.relpath(abs_path, WORKSPACE)
    return relative


def under_uploads(relative):
    return relative == "uploads" or relative.startswith("uploads" + os.sep) or relative.startswith("uploads/")


def utf8_encodable(text):
    """不是合法 UTF-8 的文件名进不了 JSON，也没法通过参数传回来，直接跳过。"""
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def entry_record(abs_path, relative):
    info = os.stat(abs_path, follow_symlinks=False)
    return {
        "path": relative.replace(os.sep, "/"),
        "size": int(info.st_size),
        "mtime": int(info.st_mtime_ns // 1_000_000),
    }


def walk_files(base_abs, depth_left, since, records):
    """列目录里的普通文件；符号链接（文件和目录）都跳过。"""
    with os.scandir(base_abs) as entries:
        for entry in entries:
            try:
                is_link = entry.is_symlink()
            except OSError:
                continue
            if is_link:
                continue
            try:
                is_file = entry.is_file(follow_symlinks=False)
                is_dir = entry.is_dir(follow_symlinks=False)
            except OSError:
                continue
            relative = workspace_relative(entry.path)
            if not utf8_encodable(relative):
                continue
            if is_dir:
                if since is not None:
                    walk_files(entry.path, 0, since, records)
                elif depth_left > 0:
                    walk_files(entry.path, depth_left - 1, since, records)
                continue
            if not is_file:
                continue
            if since is not None and under_uploads(relative):
                continue
            try:
                record = entry_record(entry.path, relative)
            except FileNotFoundError:
                continue
            if since is not None and record["mtime"] < since:
                continue
            records.append(record)


def command_cat(options):
    target = resolve(options.path)
    with open(target, "rb") as handle:
        shutil.copyfileobj(handle, sys.stdout.buffer, length=64 * 1024)
    sys.stdout.buffer.flush()


def command_read(options):
    if options.offset < 1:
        raise ToolError(2, "offset 从 1 开始")
    if options.limit < 0:
        raise ToolError(2, "limit 不能是负数")
    if options.limit == 0:
        return
    target = resolve(options.path)
    collected = bytearray()
    line_number = 0
    last_line = options.offset + options.limit - 1
    with open(target, "rb") as handle:
        for line in handle:
            line_number += 1
            if line_number < options.offset:
                continue
            if line_number > last_line:
                break
            remaining = READ_MAX_BYTES - len(collected)
            if remaining <= 0:
                break
            collected += line[:remaining]
            if len(collected) >= READ_MAX_BYTES:
                break
    sys.stdout.buffer.write(bytes(collected))
    sys.stdout.buffer.flush()


def command_write(options):
    target = resolve(options.path)
    payload = sys.stdin.buffer.read()
    parent = os.path.dirname(target)
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, exist_ok=True)
    with open(target, "wb") as handle:
        handle.write(payload)


def command_list(options):
    if options.depth < 0:
        raise ToolError(2, "depth 不能是负数")
    base = resolve(options.path)
    since = options.since
    records = []
    try:
        info = os.lstat(base)
    except FileNotFoundError:
        raise ToolError(3, "目录或文件不存在") from None
    if stat.S_ISLNK(info.st_mode):
        # 符号链接本身不列，也不跟进去。
        records = []
    elif stat.S_ISREG(info.st_mode):
        relative = workspace_relative(base)
        if utf8_encodable(relative) and (
            since is None or (not under_uploads(relative) and int(info.st_mtime_ns // 1_000_000) >= since)
        ):
            records.append(entry_record(base, relative))
    elif stat.S_ISDIR(info.st_mode):
        walk_files(base, options.depth, since, records)
    else:
        raise ToolError(1, "不是普通文件或目录")
    records.sort(key=lambda record: record["path"])
    sys.stdout.buffer.write(json.dumps(records, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.write(b"\n")
    sys.stdout.buffer.flush()


def build_parser():
    parser = UsageParser(prog="tools.py", add_help=False)
    subparsers = parser.add_subparsers(dest="command", required=True)

    cat = subparsers.add_parser("cat", add_help=False)
    cat.add_argument("--path", required=True)
    cat.set_defaults(handler=command_cat)

    read = subparsers.add_parser("read", add_help=False)
    read.add_argument("--path", required=True)
    read.add_argument("--offset", type=int, default=DEFAULT_OFFSET)
    read.add_argument("--limit", type=int, default=DEFAULT_LIMIT)
    read.set_defaults(handler=command_read)

    write = subparsers.add_parser("write", add_help=False)
    write.add_argument("--path", required=True)
    write.set_defaults(handler=command_write)

    listing = subparsers.add_parser("list", add_help=False)
    listing.add_argument("--path", default=".")
    listing.add_argument("--depth", type=int, default=DEFAULT_DEPTH)
    listing.add_argument("--since", type=int, default=None)
    listing.set_defaults(handler=command_list)

    return parser


def main(argv):
    try:
        options = build_parser().parse_args(argv)
        options.handler(options)
        return 0
    except ToolError as error:
        sys.stderr.write(one_line(error.message) + "\n")
        return error.code
    except BrokenPipeError:
        return 0
    except (OSError, ValueError) as error:
        try:
            fail_from_oserror(error)
        except ToolError as tool_error:
            sys.stderr.write(one_line(tool_error.message) + "\n")
            return tool_error.code
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
