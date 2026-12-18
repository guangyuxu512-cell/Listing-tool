"""Build a portable Windows archive from a verified previously released runtime."""
import argparse
import hashlib
import json
import os
import shutil
import zipfile
from datetime import datetime
from pathlib import Path, PurePosixPath


def digest(file):
    result = hashlib.sha256()
    with file.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


parser = argparse.ArgumentParser()
parser.add_argument('--baseline', required=True, type=Path)
parser.add_argument('--baseline-sha256', required=True)
parser.add_argument('--output', required=True, type=Path)
args = parser.parse_args()
project = Path(__file__).resolve().parent.parent
prefix = '聚水潭抖音上架/'
if args.output.exists():
    raise SystemExit('目标安装包已存在，未覆盖')
temporary = args.output.with_name(args.output.name + '.building')
if temporary.exists():
    raise SystemExit('临时安装包已存在，未覆盖')
if digest(args.baseline) != args.baseline_sha256.lower():
    raise SystemExit('基线安装包校验失败')
package = json.loads((project / 'package.json').read_text(encoding='utf8'))
fresh = {'resources/app/package.json': project / 'package.json', '使用说明.md': project / '使用说明.md'}
dist = Path(os.environ.get('LISTING_DIST_ROOT') or project / 'dist').resolve()
for file in dist.rglob('*'):
    if file.is_file():
        fresh['resources/app/dist/' + file.relative_to(dist).as_posix()] = file
for name in ['main.cjs', 'publisher-child.cjs', 'maintenance/resume-legacy-job.cjs',
             'engine/publisher-engine.exe', 'engine/jst-slider.exe']:
    if 'resources/app/dist/' + name not in fresh:
        raise SystemExit('缺少构建文件：' + name)
with zipfile.ZipFile(args.baseline) as source, zipfile.ZipFile(temporary, 'x', zipfile.ZIP_DEFLATED, compresslevel=5, allowZip64=True) as target:
    seen = set()
    for info in source.infolist():
        parts = PurePosixPath(info.filename).parts
        if not info.filename.startswith(prefix) or '..' in parts or '\\' in info.filename or info.filename in seen:
            raise SystemExit('基线安装包路径无效')
        seen.add(info.filename)
        relative = info.filename[len(prefix):]
        if relative.startswith('resources/app/') or relative == '使用说明.md' or info.is_dir():
            continue
        # Preserve the content, not the old archive's misleading 1980 dates.
        info.date_time = datetime.now().timetuple()[:6]
        with source.open(info) as src, target.open(info, 'w', force_zip64=True) as dst:
            shutil.copyfileobj(src, dst, 1024 * 1024)
    for name, file in fresh.items():
        target.write(file, prefix + name)
with zipfile.ZipFile(temporary) as archive:
    if archive.testzip() or len(archive.namelist()) != len(set(archive.namelist())):
        raise SystemExit('安装包完整性检查失败')
    for name, file in fresh.items():
        if hashlib.sha256(archive.read(prefix + name)).hexdigest() != digest(file):
            raise SystemExit('文件不匹配：' + name)
    if json.loads(archive.read(prefix + 'resources/app/package.json'))['version'] != package['version']:
        raise SystemExit('安装包版本不匹配')
os.replace(temporary, args.output)
print(json.dumps({'path': str(args.output), 'bytes': args.output.stat().st_size,
                  'sha256': digest(args.output), 'version': package['version']}, ensure_ascii=False), flush=True)
