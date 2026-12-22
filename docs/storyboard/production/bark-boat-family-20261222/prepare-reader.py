"""Stage the approved family edition of «Кораблик из коры» (Miguel #1628) into the reader.

Copies reviewed bytes verbatim; nothing is re-encoded. Inputs come from the bark-boat
workspace release manifest (preview-release/public-family/manifest.json, checked by
bark-review in reviews/release/manifest-check.md):
  STAGE/webp/scene-NNN.webp, title-ru.webp, miniature.webp  (reader WebPs, exact bytes)
  STAGE/orig/scene-NNN.png                                   (reviewed masters)
  STAGE/bark-boat.json                                       (reader story JSON, Russian)
Usage: python3 prepare-reader.py STAGE
"""
import hashlib, json, shutil, sys
from pathlib import Path

pack = Path(__file__).resolve().parent
root = pack.parents[3]
stage = Path(sys.argv[1])
digest = lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest()
manifest = json.loads((stage / 'manifest.json').read_text())
assert manifest['counts']['pages'] == 215 and not manifest['errors']
media = root / 'docs/storyboard/images/published/bark-boat/r1'
masters = pack / 'masters'
assert not media.exists() and not masters.exists(), 'fresh directories only'
media.mkdir(parents=True); masters.mkdir(parents=True)
base = 'images/published/bark-boat/r1/'
selected = []
for row in manifest['pages']:
    n = row['page']
    webp, png = stage / f'webp/scene-{n}.webp', stage / f'orig/scene-{n}.png'
    assert digest(webp) == row['webpSha256'] and digest(png) == row['sourceSha256'], n
    shutil.copyfile(webp, media / f'scene-{n}.webp'); shutil.copyfile(png, masters / f'scene-{n}.png')
    assert digest(media / f'scene-{n}.webp') == row['webpSha256'] and digest(masters / f'scene-{n}.png') == row['sourceSha256']
    selected.append({'page': n, 'kind': row['kind'], 'admittedBy': row['admittedBy'], 'master': f'masters/scene-{n}.png',
                     'masterSha256': row['sourceSha256'], 'readingImage': base + f'scene-{n}.webp', 'readingSha256': row['webpSha256']})
for cover in manifest['covers']:
    name = Path(cover['public']).name
    shutil.copyfile(stage / 'webp' / name, media / name)
    assert digest(media / name) == cover['sha256'], name
story = json.loads((stage / 'bark-boat.json').read_text())
assert story['id'] == 'bark-boat' and len(story['scenes']) == 216
text = json.dumps(story, ensure_ascii=False).replace('"images/bark-boat/', '"' + base)
story = json.loads(text)
story = {'schemaVersion': 1, **story, 'languages': ['ru']}
for scene in story['scenes']:
    scene.pop('placeholder', None)
    if isinstance(scene.get('alt'), str):
        scene['alt'] = {'ru': scene['alt']}
(root / 'docs/storyboard/stories/bark-boat-r1.json').write_text(json.dumps(story, ensure_ascii=False, indent=2) + '\n')
(pack / 'selected-masters.json').write_text(json.dumps({'schemaVersion': 1, 'approval': manifest['approvedBy'],
    'basis': manifest['basedOn'], 'text': manifest['text'], 'heldRevisionsExcluded': manifest['heldRevisionsExcluded'],
    'covers': manifest['covers'], 'pages': selected}, ensure_ascii=False, indent=2) + '\n')
dep = root / 'assets/chapter-deployments.json'
data = json.loads(dep.read_text())
data['chapters'] = [c for c in data['chapters'] if c['id'] != 'bark-boat'] + [{'id': 'bark-boat', 'storyFile': 'docs/storyboard/stories/bark-boat-r1.json',
    'mediaRoot': 'docs/storyboard/images/published/bark-boat/r1', 'reader': 'https://mr-pinpin.github.io/chapter-bark-boat/storyboard/'}]
dep.write_text(json.dumps(data, indent=2) + '\n')
print('Prepared 215 pages (Russian) + cover; reading WebPs and masters copied byte-for-byte')
