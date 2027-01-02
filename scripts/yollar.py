"""Türkiye yol verisini üretir, uygulamanın gönderdiği isteklerle dener ve paketler.

Kullanım: python scripts/yollar.py <turkey.osm.pbf> <çıktı klasörü> <gün: 20270102>
Gerekli: pip install pyvalhalla==3.9.1 (telefondaki motor 3.9.2; ana ve ara sürüm aynı kalmalı)
Çıktı: yollar-<gün>.tar.gz ve yol.json. Sorun varsa hata verir, yayın yapılmaz.
"""
import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

import valhalla
from valhalla.config import get_config

# Telefondaki motorun okuyamayacağı bir değişiklikte artar: src/lib/roads.ts
FORMAT = 1
MAX_BYTES = 1_900_000_000  # GitHub dosya başına 2 GB'a izin verir
# Yol türü, il ve yerleşim yoğunluğuna göre gerçek hızlar (MIT). Rota sunucusu da bunu kullanır; olmazsa hız sınırı
# gerçek hız sayılır, süreler yaklaşık dörtte bir kısa çıkar.
SPEEDS = (
    'https://raw.githubusercontent.com/OpenStreetMapSpeeds/schema/c9c6872d5ec656f5d290944b44eb1a103ed539fa/default_speeds.json',
    '9953f78c2407b8d2e3701fce6cc93c6a91b207a365a5d2f5564a6d1c231e5ba7',
)
THREADS = os.cpu_count() if os.environ.get('CI') else max(1, os.cpu_count() - 2)


def main(pbf: Path, out: Path, release: str) -> None:
    tiles = out / 'tiles'
    tar = out / f'yollar-{release}.tar'
    tiles.mkdir(parents=True, exist_ok=True)
    speeds = out / 'hizlar.json'
    if not speeds.exists():
        with urllib.request.urlopen(SPEEDS[0], timeout=60) as answer:
            speeds.write_bytes(answer.read())
    assert hashlib.sha256(speeds.read_bytes()).hexdigest() == SPEEDS[1], 'hız tablosu beklenen dosya değil'
    config = get_config(tile_extract=tiles, tile_dir=tiles, verbose=True)
    config['mjolnir'].update(
        tile_extract=str(tar), admin=str(out / 'admin.sqlite'), timezone='', traffic_extract='', landmarks='', transit_dir='',
        transit_feeds_dir='', default_speeds_config=str(speeds), concurrency=THREADS,
    )
    config['additional_data']['elevation'] = ''
    settings = out / 'valhalla.json'
    settings.write_text(json.dumps(config))
    if not tar.exists():
        run('valhalla_build_admins', '-c', settings, pbf)
        run('valhalla_build_tiles', '-c', settings, pbf)
        # Dizinli paket: telefon dosyayı baştan taramadan açar.
        subprocess.run([tool('valhalla_build_extract'), '-c', settings, '--overwrite'], check=True)
    check(settings, tar)
    packed = tar.with_suffix('.tar.gz')
    with tar.open('rb') as source, gzip.GzipFile(packed, 'wb', compresslevel=6, mtime=0) as target:
        shutil.copyfileobj(source, target, 1 << 20)
    size = packed.stat().st_size
    assert size < MAX_BYTES, f'{size} bayt, GitHub kabul etmez'
    with packed.open('rb') as file:
        md5 = hashlib.file_digest(file, 'md5').hexdigest()
    info = {
        'format': FORMAT, 'release': int(release), 'name': packed.name, 'size': size, 'md5': md5,
        'unpacked': tar.stat().st_size, 'engine': valhalla.__version__,
    }
    (out / 'yol.json').write_text(json.dumps(info, indent=2) + '\n')
    print(json.dumps(info))


def tool(name: str) -> str:
    path = shutil.which(name, path=str(Path(sys.executable).parent)) or shutil.which(name)
    assert path, f'{name} bulunamadı'
    return path


def run(program: str, *args) -> None:
    """Ayrıntılı çıktı yalnızca hata olunca yazılır."""
    env = dict(os.environ, PATH=str(Path(sys.executable).parent) + os.pathsep + os.environ['PATH'])
    done = subprocess.run(
        [sys.executable, '-m', 'valhalla', program, *map(str, args)], env=env, capture_output=True, text=True, errors='replace',
    )
    if done.returncode:
        print((done.stdout + done.stderr)[-6000:])
        raise SystemExit(f'{program} hata verdi: {done.returncode}')
    print(program, 'bitti', flush=True)


def check(settings: Path, tar: Path) -> None:
    """Yalnızca paketten okuyarak, uygulamanın istek biçimiyle birkaç bilinen yolculuk."""
    config = json.loads(settings.read_text())
    config['mjolnir'].update(tile_dir='', tile_extract=str(tar))
    actor = valhalla.Actor(config)
    # En az ve en çok km, en az ve en çok dakika
    trips = [
        ('İstanbul - Ankara', 'auto', (28.979, 41.015), (32.854, 39.920), 400, 520, 255, 360),
        ('İzmir - Antalya', 'motorcycle', (27.138, 38.419), (30.713, 36.897), 380, 560, 270, 450),
        ('Erzurum - Van', 'auto', (41.276, 39.905), (43.380, 38.494), 330, 480, 230, 420),
        ('Edirne - Hakkari', 'auto', (26.557, 41.677), (43.739, 37.577), 1600, 2150, 1080, 1700),
        ('Ankara içi', 'pedestrian', (32.854, 39.920), (32.838, 39.931), 1.5, 5, 18, 70),
        ('Bursa içi', 'bicycle', (29.061, 40.183), (28.985, 40.213), 6, 14, 20, 60),
    ]
    for name, costing, start, end, least, most, soonest, latest in trips:
        answer = actor.route({
            'locations': [{'lon': lon, 'lat': lat} for lon, lat in (start, end)], 'costing': costing,
            'units': 'kilometers', 'language': 'tr-TR', 'turn_lanes': True,
        })
        length = answer['trip']['summary']['length']
        minutes = answer['trip']['summary']['time'] / 60
        assert least <= length <= most, f'{name}: {length} km, {least}-{most} olmalı'
        assert soonest <= minutes <= latest, f'{name}: {minutes:.0f} dakika, {soonest}-{latest} olmalı'
        steps = [m['instruction'] for leg in answer['trip']['legs'] for m in leg['maneuvers']]
        assert any('dön' in step or 'devam' in step for step in steps), f'{name}: tarif Türkçe değil'
        print(f'{name}: {length:.0f} km, {minutes:.0f} dk, {len(steps)} adım')
    limits = actor.trace_attributes({
        'encoded_polyline': actor.route({
            'locations': [{'lon': 29.06, 'lat': 40.20}, {'lon': 28.98, 'lat': 40.60}], 'costing': 'auto',
        })['trip']['legs'][0]['shape'],
        'costing': 'auto', 'shape_match': 'edge_walk',
        'filters': {'attributes': ['edge.speed_limit'], 'action': 'include'},
    })
    assert any(edge.get('speed_limit') for edge in limits['edges']), 'hız sınırı bulunamadı'


if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), sys.argv[3])
