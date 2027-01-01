# Nereye? verileri

Türkiye'deki yerler, trafik kameraları ve adresler; "Nereye?" uygulamasının okuduğu biçimde.

- **Kendiliğinden güncellenir:** her pazartesi `.github/workflows/guncelle.yml` en yeni OpenStreetMap ve Overture Maps verisini indirir, birleştirir, denetler ve [yayınlar](../../releases/latest). Veri eksilmiş görünürse yayın yapılmaz, önceki sürüm kalır.
- **Hemen güncellemek için:** Actions > Verileri güncelle > Run workflow.
- `veri.json`: son sürümün günü, dosya boyları ve kayıt sayıları.

Kod, uygulama projesinden `npm run data-repo` ile kopyalanır; burada elle değiştirme.

## Kaynaklar ve lisans

- `places.db` ve `addresses.db`, [OpenStreetMap](https://www.openstreetmap.org/copyright) verisinden türetilmiştir: © OpenStreetMap katkıda bulunanlar, [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Bu dosyalar da ODbL 1.0 ile sunulur.
- [Overture Maps Foundation](https://docs.overturemaps.org/attribution/) yerleri ve sınırları: kaynağına göre CDLA-Permissive 2.0, Apache 2.0, CC0 1.0, ODbL.
- OpenStreetMap dosyası [Geofabrik](https://download.geofabrik.de)'ten indirilir.
