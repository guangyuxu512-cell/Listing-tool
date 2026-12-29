from pathlib import Path
import os,json,subprocess,hashlib,plistlib,sys
root=Path.cwd()
if sys.platform!='darwin' or root.parent!=Path.home()/'DevTest/Listing-tool':
 raise SystemExit('测试须在独立 Mac 构建目录内运行')
tag=sys.argv[1]
if not tag.isalnum():raise SystemExit('无效的构建标识')
dmg=next((root/'out'/tag).glob('*.dmg'))
want=json.loads((root/'evidence'/(tag+'.json')).read_text())
assert hashlib.sha256(dmg.read_bytes()).hexdigest()==want['sha256']
def command(*args):
 return subprocess.run([str(arg) for arg in args],text=True,capture_output=True,check=True).stdout
def tree(app):
 rows={}
 for f in sorted(app.rglob('*')):
  if f.is_symlink(): rows[str(f.relative_to(app))]='link:'+os.readlink(f)
  elif f.is_file(): rows[str(f.relative_to(app))]=hashlib.sha256(f.read_bytes()).hexdigest()
 return rows
base=root/'tmp'/('accept-'+tag)
base.mkdir()
mount=base/'volume'
mount.mkdir()
apps=base/'Applications'
apps.mkdir()
previous=tree(apps)
command('hdiutil','attach','-readonly','-nobrowse','-noautoopen','-mountpoint',mount,dmg)
try:
 guide=(mount/'使用与回退.txt').read_text(encoding='utf-8')
 assert guide.splitlines()[0].endswith(' · '+want['version'])
 assert '通过思余管家验签切换' in guide and '取回 0.' not in guide
 source=mount/'思余上架.app'
 command('codesign','--verify','--deep','--strict',source)
 source_files=tree(source)
 program=apps/source.name
 command('ditto',source,program)
 assert source_files==tree(program)
finally:
 command('hdiutil','detach',mount)
command('codesign','--verify','--deep','--strict',program)
metadata=plistlib.loads((program/'Contents/Info.plist').read_bytes())
assert metadata.get('LSUIElement') is True
assert metadata['CFBundleShortVersionString']==want['version'] and metadata['CFBundleVersion']==str(want['build'])
assert metadata['CFBundleDisplayName']=='思余上架' and metadata['CFBundleName']==metadata['CFBundleExecutable']
helper=metadata['CFBundleName']+' Helper'
assert (program/'Contents/Frameworks'/(helper+'.app')/'Contents/MacOS'/helper).is_file()
ui=program/'Contents/Resources/app/ui'
assert (ui/'brand.svg').read_bytes()==(root/'input/app/ui/brand.svg').read_bytes()
assert (ui/'publishing.js').is_file() and not (ui/'preflight.js').exists()
assert '聚水潭' not in (ui/'index.html').read_text()
assert (program/'Contents/Resources/app/main.cjs').read_bytes()==(root/'input/app/main.cjs').read_bytes()
assert (program/'Contents/Resources'/metadata['CFBundleIconFile']).stat().st_size>4096
exe=program/'Contents/MacOS'/metadata['CFBundleExecutable']
assert command('lipo','-archs',exe).strip()=='arm64'
payload=program/'Contents/Resources/app'
for relative in ['publisher-child.cjs','engine/shelves_target.json']:
 assert (payload/relative).read_bytes()==(root/'input/app'/relative).read_bytes()
for binary in ['publisher-engine','jst-slider']:
 command('lipo',payload/'engine'/binary,'-verify_arch','arm64')
runs=[]
for i in range(2):
 log=root/'tmp'/('boot-'+tag+str(i)+'.log')
 with open(log,'w') as logFile:
  proc=subprocess.run([str(exe),'--mac-self-test'],stdout=subprocess.PIPE,stderr=logFile,text=True,timeout=70)
 if proc.returncode!=0:
  print('boot status',proc.returncode, proc.stdout[:220] if proc.stdout.startswith('SIYU_MAC_CHECK') else 'no result')
  raise SystemExit(3)
 data=json.loads([s for s in proc.stdout.splitlines() if s.startswith('SIYU_MAC_CHECK ')][0].split(' ',1)[1])
 assert data['version']==want['version'] and data['arch']=='arm64' and data['connected'] and data['blocked'] and data['settings']
 runs.append(data)
 print('launch',i+1,data,flush=True)
env=dict(os.environ,ELECTRON_RUN_AS_NODE='1',LISTING_MAC_QA_APP=str(payload),TMPDIR=str(root/'tmp'))
with (root/'evidence'/('workers-'+tag+'.txt')).open('w') as output:
 subprocess.run([exe,root/'qa/workers.mjs'],env=env,stdout=output,stderr=subprocess.STDOUT,check=True,timeout=400)
assert tree(program)==source_files
# First edition rollback: move the test application back out of the isolated app folder.
program.rename(base/'retired-test.app')
assert tree(apps)==previous
facts={'files':len(source_files),'digest':hashlib.sha256(json.dumps(source_files,sort_keys=True).encode()).hexdigest(),'launches':runs,'icon':metadata['CFBundleIconFile'],'restored':tree(apps)==previous}
(root/'evidence'/('smoke-'+tag+'.json')).write_text(json.dumps(facts))
print(facts)
