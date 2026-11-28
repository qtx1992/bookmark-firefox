"""从 git 提交生成 AMO 用的源码包，并自证可重现。

流程：
  1. git archive 当前提交 → 临时 zip（保证与提交一致，不含 .git / dist）
  2. 过滤掉 screenshots/（商店截图，审核不需要）和 .gitignore / .gitattributes
  3. 用解包出来的源码重新跑 scripts/pack.py
  4. 逐文件比对重新打出的 xpi 与提交的 xpi，证明可重现

用法：
    python scripts/make-source.py                    # 输出 dist/bookmark-<ver>-source.zip
    python scripts/make-source.py --keep-shots       # 保留 screenshots/
"""

import argparse
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")

# 不进源码包（审核无关的仓库维护文件）
DROP_FILES = {".gitignore", ".gitattributes"}
DROP_DIRS = {"screenshots"}


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_manifest_version():
    with open(os.path.join(ROOT, "manifest.json"), encoding="utf-8") as f:
        return json.load(f)["version"]


def git_archive():
    fd, tmp = tempfile.mkstemp(suffix=".zip")
    os.close(fd)
    subprocess.run(
        ["git", "archive", "--format=zip", "-o", tmp, "HEAD"],
        cwd=ROOT, check=True,
    )
    return tmp


def filter_zip(src_zip, dst_zip, keep_shots):
    dropped = []
    with zipfile.ZipFile(src_zip) as zin, \
         zipfile.ZipFile(dst_zip, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zout:
        for item in zin.infolist():
            name = item.filename
            top = name.split("/", 1)[0]
            if name in DROP_FILES:
                dropped.append(name)
                continue
            if not keep_shots and top in DROP_DIRS:
                dropped.append(name)
                continue
            zout.writestr(item, zin.read(name))
    return dropped


def verify_reproducible(src_zip, version, expected_xpi):
    """解包源码、重新构建、逐文件比对"""
    work = tempfile.mkdtemp(prefix="bk-src-")
    try:
        with zipfile.ZipFile(src_zip) as z:
            z.extractall(work)

        pack = os.path.join(work, "scripts", "pack.py")
        if not os.path.exists(pack):
            return False, "源码包内缺少 scripts/pack.py"

        out_xpi = os.path.join(work, "dist", f"bookmark-{version}.xpi")
        subprocess.run(
            [sys.executable, pack, "--out", out_xpi],
            cwd=work, check=True, stdout=subprocess.DEVNULL,
        )

        if not os.path.exists(expected_xpi):
            return None, f"未找到对比用的 {expected_xpi}（跳过多余比对）"

        def entries(path):
            with zipfile.ZipFile(path) as z:
                return {i.filename: hashlib.sha256(z.read(i.filename)).hexdigest()
                        for i in z.infolist()}

        a = entries(out_xpi)
        b = entries(expected_xpi)

        only_new = sorted(set(a) - set(b))
        only_old = sorted(set(b) - set(a))
        differ = sorted(k for k in set(a) & set(b) if a[k] != b[k])

        if only_new or only_old or differ:
            detail = []
            if only_new: detail.append(f"重建包多出: {only_new}")
            if only_old: detail.append(f"重建包缺少: {only_old}")
            if differ: detail.append(f"内容不同: {differ}")
            return False, "; ".join(detail)

        return True, f"{len(a)} 个文件逐字节一致"
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep-shots", action="store_true", help="保留 screenshots/")
    args = ap.parse_args()

    os.makedirs(DIST, exist_ok=True)
    version = read_manifest_version()
    out = os.path.join(DIST, f"bookmark-{version}-source.zip")

    print(f"源码版本: {version}")

    tmp = git_archive()
    try:
        dropped = filter_zip(tmp, out, args.keep_shots)
    finally:
        os.remove(tmp)

    size = os.path.getsize(out)
    with zipfile.ZipFile(out) as z:
        names = z.namelist()

    print(f"已生成: {out}")
    print(f"大小:   {size:,} 字节")
    print(f"条目:   {len(names)} 个")
    if dropped:
        print(f"已排除: {len(dropped)} 个（{', '.join(sorted(set(d.split('/')[0] for d in dropped)))}）")
    print()
    for n in sorted(names):
        print(f"  {n}")

    # 自证可重现
    print()
    print("=== 可重现性验证 ===")
    expected = os.path.join(DIST, f"bookmark-{version}.xpi")
    ok, msg = verify_reproducible(out, version, expected)
    if ok is True:
        print(f"通过: 从源码包重建的 xpi 与 {os.path.basename(expected)} {msg}")
    elif ok is None:
        print(f"跳过: {msg}")
    else:
        print(f"失败: {msg}")
        sys.exit(1)


if __name__ == "__main__":
    main()
