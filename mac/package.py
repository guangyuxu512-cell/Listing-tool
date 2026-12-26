"""Package an isolated arm64 test build. Never installs or replaces a user's app."""
import hashlib, json, os, pathlib, plistlib, shutil, subprocess, sys
from pathlib import Path

def run(*cmd):
    subprocess.run([str(c) for c in cmd],check=True)
def sha(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        for b in iter(lambda:f.read(1048576), b''):
            h.update(b)
    return h.hexdigest()
def plist(path,**fields):
    info=plistlib.loads(path.read_bytes())
    info.update(fields)
    for k in ['CFBundleURLTypes','CFBundleDocumentTypes','UTExportedTypeDeclarations','UTImportedTypeDeclarations']:
        info.pop(k,None)
    path.write_bytes(plistlib.dumps(info))

root=Path(os.environ['LISTING_MAC_ROOT']).resolve(strict=True)
if sys.platform!='darwin' or os.uname().machine!='arm64' or root.parent != Path.home()/'DevTest/Listing-tool':
    raise SystemExit('Apple Silicon + isolated project directory required')
src=root/'input'
pkg=json.loads((src/'app/package.json').read_text())
ver=pkg['version']
archive=root/'cache'/('electron-v'+pkg['electron']+'-darwin-arm64.zip')
if sha(archive)!=pkg['arm64ZipSha256']: raise SystemExit('Electron checksum mismatch')
dist=root/'out'/sys.argv[1]
if dist.parent!=root/'out' or dist.name in ('.','..') or dist.exists(): raise SystemExit('Use a new output directory')
dist.mkdir()
runtime=dist/'runtime'
run('ditto','-x','-k',archive,runtime)
volume=dist/'volume'
volume.mkdir()
name='SiyuListingMac'
app=volume/(pkg['productName']+'.app')
(runtime/'Electron.app').rename(app)
contents=app/'Contents'
resources=contents/'Resources'
(contents/'MacOS/Electron').rename(contents/'MacOS'/name)
plist(contents/'Info.plist',CFBundleIdentifier=pkg['bundleId'],CFBundleName=name,CFBundleDisplayName=pkg['productName'],
      CFBundleExecutable=name,CFBundleShortVersionString=ver,CFBundleVersion=str(pkg['build']),CFBundleIconFile='Siyu.icns',
      LSApplicationCategoryType='public.app-category.business',NSHumanReadableCopyright='思余 · 聚水潭上架')
for helper in (contents/'Frameworks').glob('Electron Helper*.app'):
    old=helper.stem
    new=old.replace('Electron',name,1)
    folder=helper/'Contents'
    (folder/'MacOS'/old).rename(folder/'MacOS'/new)
    suffix=old.split('Helper')[-1].strip(' ()').lower()
    plist(folder/'Info.plist',CFBundleName=new,CFBundleExecutable=new,
          CFBundleIdentifier=pkg['bundleId']+'.helper'+('.'+suffix if suffix else ''))
    helper.rename(helper.with_name(new+'.app'))
# Keep only the selected program in Resources. Do not copy QA or test fixtures.
for default in ['default_app.asar','electron.icns']:
    (resources/default).rename(runtime/default)
target=resources/'app'
target.mkdir()
for filename in ['package.json','preload.cjs','main.cjs','index.html','renderer.js','app.css']:
    shutil.copyfile(src/'app'/filename,target/filename)
    if sha(src/'app'/filename)!=sha(target/filename): raise SystemExit('application copy mismatch')
for filename in ['LICENSE','LICENSES.chromium.html']:
    shutil.copyfile(runtime/filename,resources/filename)
shutil.copyfile(src/'dependencies.txt',resources/'Licenses.txt')
images=dist/'Siyu.iconset'
images.mkdir()
run('swift',src/'icon.swift',images)
run('iconutil','-c','icns',images,'-o',resources/'Siyu.icns')
run('xattr','-cr',app)
run('codesign','--force','--deep','--sign','-','--timestamp=none',app)
run('codesign','--verify','--deep','--strict',app)
run('lipo',contents/'MacOS'/name,'-verify_arch','arm64')
(volume/'Applications').symlink_to('/Applications',target_is_directory=True)
shutil.copyfile(src/'guide.txt',volume/'使用与回退.txt')
dmg=dist/('SiyuListing-'+ver+'-mac-arm64.dmg')
run('hdiutil','create','-quiet','-format','UDZO','-volname','思余上架 '+ver,'-srcfolder',volume,dmg)
run('codesign','--force','--sign','-','--timestamp=none',dmg)
run('codesign','--verify','--strict',dmg)
run('hdiutil','verify','-quiet',dmg)
print(json.dumps({'sha256':sha(dmg),'size':dmg.stat().st_size,'version':ver,'build':pkg['build'],'arch':'arm64'}))
