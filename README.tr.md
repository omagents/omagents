# OmAgents

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-Plugin-blue)](https://opencode.ai)
[![npm version](https://img.shields.io/npm/v/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![npm downloads](https://img.shields.io/npm/dm/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![GitHub stars](https://img.shields.io/github/stars/omagents/omagents?style=social)](https://github.com/omagents/omagents/stargazers)

[English](README.md) | [简体中文](README.zh-cn.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

**Daha az tören. Daha çok yetenek.**

OmAgents; **OpenCode**, **Codex**, **DeepSeek Harness (DSH)** ve **Pi** ortamlarına **31 beceri (16 OmAgents + 15 Superpowers)**, MCP entegrasyonları, kalıcı arka plan işleri, uyarlanabilir Deep Research ve Python araçları ekler. Paylaşılan Core paketi, durum yönetimini ve ortamdan bağımsız davranışı tutarlı tutar.

- **Varsayılan olarak yerel.** Ortamın araçları, subagent'ları ve arayüzleri yönetimi elinde tutar; ikinci bir agent loop, ikinci bir LLM router veya zorunlu metodoloji yoktur.
- **Önemli yerlerde deterministik.** Kod; durum, bütçe, kira (lease) ve doğrulamayı yönetirken model anlam ve anlatıyı değerlendirir.
- **İstem şişmesi olmadan yetenek.** Kompakt rehberli yönlendirme ile Board/durum bağlamı küçük kalır; tam beceriler ve büyük MCP şemaları isteğe bağlı yüklenir.

---

## Kurulum

Kullandığınız ortam (host) için uygun paketi seçin. Kurulum aracı konumsal bir ortam argümanı almaz.

```bash
# OpenCode
npx @omagents/omagents

# Codex
npx @omagents/omagents-codex

# DeepSeek Harness
dsh plugin --profile web add @omagents/omagents-dsh

# Pi
npx @omagents/omagents-pi
```

Kurulumdan sonra ortamı yeniden başlatın. `@omagents/core` bağımlılık olarak otomatik kurulur; **ayrı bir eklenti olarak kurmayın**. Mevcut sürüm adayı beş paketin tamamını **0.32.0** sürümünde hizalar.

Python tabanlı beceriler için PATH üzerinde Python 3.11+ bulunmalıdır. DSH, Node.js `^24.22.3 || >=26.13.1` ve DSH `>=0.4.0-rc.1 <0.4.1-0` gerektirir. Pi için Pi `>=1.10.0 <2` gerekir. Profil başına Board Service veya ayrı bir Board çalışma zamanı yoktur: OpenCode ve DSH süreç içi Board kullanır, Pi her parent Session olayını ana süreçte yazar.

## Destek Matrisi

| Ortam veya rol                                  | Paket                      | Kurulum                                               | Beceriler                                             | Arka plan yürütme ve kurtarma                                                                                                                                     | Yönetim yüzeyi                                                                       |
| :---------------------------------------------- | :------------------------- | :---------------------------------------------------- | :---------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------- |
| **OpenCode 1.x ve OpenCode 2.x**                | `@omagents/omagents`       | `npx @omagents/omagents`                              | **31**: 16 OmAgents + 15 Superpowers                  | V1 `task(background: true)` kullanır; V2 ise her zaman arka planda çalışan yerel `subagent(...)` kullanır. İşlem içi Core Job Board, tamamlanma teslimi ve kurtarma. | `/ps`, `parallel_status`, `cancel_task`, üst bağlam sonuçları ve OpenCode TUI durumu |
| **Codex**                                       | `@omagents/omagents-codex` | `npx @omagents/omagents-codex`                        | **31**: 16 OmAgents + 15 Superpowers                  | Codex yerel alt ajanları. OpenCode paralel motoru ve DSH Web Job Board kurulmaz.                                                                                  | Codex yerel arayüzü ve becerileri                                                    |
| **DeepSeek Harness (DSH)**                      | `@omagents/omagents-dsh`   | `dsh plugin --profile web add @omagents/omagents-dsh` | **31**: 16 OmAgents + 15 Superpowers                  | Yerel eşzamansız `subagent` yaşam döngüsü, süreç içi Board, iptal, kurtarma, `/ps`, `parallel_status` ve `cancel_task`                                    | Yetkili Remote `watchJobs` akışı ve yerel React Web Job Board                        |
| **Pi**                                          | `@omagents/omagents-pi`    | `npx @omagents/omagents-pi`                           | **31**: 16 OmAgents + 15 Superpowers                  | Session-local Core Job Board üzerinden gerçek arka plan `pi` alt oturumları, `sessions/<parentSessionId>/board.jsonl` içinde kalıcı kayıt, iptal ve yeniden başlatma kurtarması              | `/ps`, `parallel_status`, `cancel_task` ve üst bağlam sonuçları                      |
| **Paylaşılan kütüphane, ortam eklentisi değil** | `@omagents/core`           | Otomatik bağımlılık; ayrı kullanıcı kurulumu yok      | Paylaşılan beceri tanımları ve Superpowers varlıkları | Ortamdan bağımsız yürütme durumu, kalıcılık, MCP çözümlemesi, araştırma varlıkları ve Python ortamları                                                            | Bağımsız arayüz yok                                                                  |

Tüm ortam paketleri yalnızca hizalanmış Core sürümüne bağımlıdır; hiçbir zaman başka bir ortam paketine bağımlı değildir.

**OpenCode 1.x dondurulmuştur.** Üst kaynak onu yayınlamayı bıraktı (son sürüm `v1.19.6`, 2026-11-17) ve kurulum programı artık V1 eklenti kodunu yükleyemeyen OpenCode 2'ye yükseltmeyi öneriyor. OmAgents çift giriş noktasını yalnızca 1.x kullanıcıları çalışmaya devam etsin diye korur, V1'e özel yeni özellik eklemez ve bu desteği **2027-05-01** tarihinde veya sonrasında yayınlanan ilk sürümde kaldırır.

## Güncelleme

OmAgents'ın OpenCode eklentisi OpenCode'un eklenti güncelleme kurallarını izler.

- Yükleyici, eklentiyi çıplak paket adıyla (`@omagents/omagents`) kaydeder. Çıplak ad, OpenCode'un yüklediği sürümde kalır ve kendini asla güncellemez; `npx @omagents/omagents` komutunu yeniden çalıştırmak yalnızca yapılandırmayı (`websearch` varsayılanı dahil) tazeler, yüklenmiş eklentiyi güncellemez.
- Güncellemeleri istediğiniz zaman elle kontrol edip yükleyin:

  ```bash
  opencode plugin check                      # kullanılabilir güncellemeleri raporla
  opencode plugin update @omagents/omagents  # yayınlanan en son sürümü yükle
  ```

- Otomatik güncelleme için — başlangıçta ve her 24 saatte bir kontrol, yerinde yeniden yükleme, yeni sürüm yüklenemezse önceki sürümün çalışmaya devam etmesi — `opencode.json` içinde bir sürümü takip edin:

  ```json
  { "plugins": ["@omagents/omagents@latest"] }
  ```

  `@omagents/omagents@^0.17` gibi bir sürüm aralığı yalnızca aralık içindeki sürümlere geçer. Girdiyi düzenledikten sonra OpenCode'u yeniden başlatın.

- Codex, DSH ve Pi, kendi yükleyicilerini yeniden çalıştırarak güncellenir: `npx @omagents/omagents-codex` kopyalanan Search Proxy'yi ve sağlayıcı/kimlik bilgisi anlık görüntüsünü tazeler, `dsh plugin --profile web add @omagents/omagents-dsh` DSH paket satırını tazeler ve `npx @omagents/omagents-pi` ise `~/.pi/agent/settings.json` içindeki Pi paket girdisini tazeler.

## İstem Önbelleği Uyumluluğu

Önbellekleme, ortamın AI katmanı ve model rotası tarafından sağlanır; OmAgents yalnızca kendi tur başına içeriğinin konumunu denetler. Bu tablo bu yerleşimi kaydeder, ölçülmüş tasarrufu değil.

| Ortam        | Token önbelleği optimizasyonu | Tur başına OmAgents içeriği                         | Yerleşim                                                         |
| :----------- | :---------------------------- | :-------------------------------------------------- | :--------------------------------------------------------------- |
| **OpenCode** | ✅                            | Job Board metin part'ı                              | Son user mesajının başı; önceki geçmiş bayt düzeyinde aynı kalır |
| **DSH**      | ✅                            | runtime-context anlık görüntüsü (sabit not + Board) | Kendi son user mesajı; yalnızca içerik değiştiğinde işlenir      |
| **Pi**       | ✅                            | Job Board notu                                      | Son user turu içinde veya bir tool sonucundan sonra eklenir      |
| **Codex**    | —                             | Yok                                                 | Kurulum sırasında üretilen statik skills ve MCP yapılandırması   |

✅, OmAgents'in tur başına içeriğinin önbelleğe alınmış geçmiş önekini geçersiz kılmadığını gösterir; önbellek isabet oranı, token veya maliyet tasarrufu garantisi değildir.

## İsteğe Bağlı Yükleme

OpenCode, DSH ve Pi; kompakt rehberli yönlendirme ile güncel Board/durum rehberliğini korurken büyük katalogları kalıcı istemde tutmaz. Codex ise kurulum sırasında üretilen statik beceri ve MCP yapılandırmasını kullanır; istek başına OmAgents yönlendirme sözleşmesi veya Job Board içermez.

- **Beceriler:** her ortam aynı 31 beceriyi alır. DSH yerel beceri sağlayıcıları, Pi ise `resources_discover` aracılığıyla yerel tembel kataloğunu kaydeder; ikisi de önce her becerinin adını, açıklamasını ve mutlak yolunu sunar, işlenmiş `SKILL.md` gövdesini yalnızca model seçtiğinde yükler. `using-superpowers` iş akışının tamamı kalıcı değildir. Aynı adlı bir beceri daha yüksek öncelikli bir kullanıcı düzeyi beceri dizininde veya güvenilen bir projenin proje düzeyi dizininde zaten varsa Pi, OmAgents kopyasını materialize etmez; böylece beceriyi çakışma uyarısı olmadan korur.
- **MCP araçları:** yerleşik sunucular her ortamın yerel MCP desteğiyle kaydedilir. DSH büyük katalogları (`agentmemory`, `github`) `on-demand` olarak işaretler; bu nedenle şemaları `mcp__<server>__load_tools` çağrılana kadar hiçbir ajanın araç listesinde yer almaz. Küçük ve araştırma açısından kritik sunucular eager kalır. Pi aynı kataloğu `mcp__<server>__<tool>` olarak sunar ve sunucu düzeyinde `exposure` bildirir (iki büyük katalog `deferred`, diğerleri `direct`).
- **Python:** yalnızca `jinja2` otomatiktir, ancak hazırlama zamanı ortama göre değişir. OpenCode V2, kalıcı tabanı plugin setup sırasında engellemeden hazırlamaya başlar; V1 ise tabanı `session.created` sırasında hazırlar; DSH, seçilen beceri gövdesi taban yorumlayıcısına başvurana kadar bekler; Pi, `session_start` sırasında ilk oturumu engellemeden başlatır. Codex, üretilen SessionStart hazırlama kancasını kullanır. Proje katmanları yalnızca proje istediğinde oluşturulur.
- **Yönlendirme sözleşmesi:** OpenCode, DSH ve Pi her sağlayıcı isteğinde kompakt bir Superpowers ve OmAgents sözleşmesi ekler. Tam beceri gövdelerini yerleştirmeden veya zorunlu bir iş akışı dayatmadan doğru araç ve beceriye rehberlik eder; temsil edilebilen tutarlı işler varsayılan olarak subagent kullanır, küçük ve sınırlı işlemler ise yerel araçları doğrudan kullanır. Pi'nin upstream Superpowers ile birlikte çalışmasında OmAgents, upstream'in yol vermesi için kararlı upstream işaretini taşır; upstream önce çalıştıysa eski tam bootstrap'i kaldırıp kompakt sözleşmeyi ekler. Böylece yalnızca işaret bulunduğunda OmAgents'i atlamak yerine yinelenen rehberlik değiştirilip birleştirilir.
- **Paralel delegasyon:** Core politikası dosyaları mekanik olarak bölmek yerine yararlı ve hazır bağımsız problem alanlarını ölçeklendirir, gereksiz keşiften kaçınır, aynı biçimli küçük düzenlemeleri toplu işler ve eksiksiz owner brief ile risk temelli doğrulama ister. Pi alt görevleri çağıranın modelini ve thinking level değerini devralır; sonraki çalışma aynı lane'in kalıcı oturumunda yeni bir attempt olarak yapılır; boştayken sürdürülür, etkinken kuyruğa alınır ve join işlemleri bağımlılık veya sentez eşiğinde gerçekleşir.
- **Pi Job Board:** `subagent` gerçek bir `pi` alt süreci başlatır ve hemen bir Job Board kimliği döndürür. Terminal sonuçlar bir kez `injected` olarak eklenir; Pi'de acknowledgement sınırı yoktur, bu nedenle OmAgents asla `acknowledged` iddiasında bulunmaz.

## Dilden Bağımsız Beceri Yönlendirmesi

31 becerinin tamamı her ortamda aynı dilden bağımsız yetenek sınırlarını paylaşır; locale sonekli beceri belgeleri veya dile özgü katalog variantları yoktur. Core, discovery ve rendering öncesinde tek bir effective-description overlay uygularken upstream Superpowers gövdelerini ve resource'larını korur; katkıcılar `node_modules/superpowers` dosyasını asla düzenlemez. Her effective description, bildirilen `Use`/`Trigger` dilbilgisine uymalı ve en fazla 320 JavaScript UTF-16 code units olmalıdır.

[Yönlendirme ve kanıt kılavuzu](docs/skill-routing.md); yapısal Office düzenlemelerini (`officecli`) açık Python iş akışlarından veya desteklenmeyen değerlendirmeden (`agents-python-tools`), salt okunur audit'i refactoring/deletion/cleanup işlemlerinden, gereksinim keşfini planning/execution aşamalarından, review istemeyi alınmış feedback'ten, release gate'leri completion check'lerden ve kod debugging'i Superpowers session diagnosis'ten ayırır.

Statik corpus doğrulaması bildirimleri denetler, model davranışının kanıtı değildir. Live observation için fresh session, gerçek skill-load event'leri ve active path/hash kanıtı gerekir. Özgün olay yeniden üretilemediği için nedensel bir yönlendirme iyileşmesi iddia edilmez. Pi shadow warning yalnızca Core kopyasının inactive olduğunu belirtir; öncelikli user kopyasının missing veya stale olduğu anlamına gelmez ve user skill değişikliğine izin vermez.

## Öne Çıkanlar

| Özellik                                   | Sundukları                                                                                                                                                   |
| :---------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Döngü Mühendisliği (Loop Engineering)** | Yinelemeli beceriler için kalıcı görev kuyrukları, yeniden denemeler, doğrulama ve devam ettirilebilir durum                                                 |
| **Superpowers**                           | Beyin fırtınası, TDD, sistematik hata ayıklama, planlar, kod inceleme, worktree'ler ve doğrulama                                                             |
| **Derin Araştırma (Deep Research)**       | Katı bütçeli `auto`/`quick`/`standard`/`deep` modları, lease ile güvenli devam, kaynak destekli kanıt, deterministik audit ve Jinja2 raporları               |
| **Paralel Yürütme**                       | OpenCode, DSH ve Pi üzerinde paylaşılan Core yürütme modeliyle ortamın kendi arka plan ajanları                                                              |
| **Kalıcı Job Board**                      | Session/süreç içi sahiplik, kapsamlı `read_artifact` erişimi, türlendirilmiş sonuç kimliği ve açık interrupted/unsupported durumları                           |
| **DSH Web Job Board**                     | Yerel React filtreleri, ayrıntılar, bildirim durumu, onaylı iptal, yeniden bağlanma ve sağlık görünümleri                                                    |
| **Pi Arka Plan Subagent'ları**            | Gerçek `pi` alt süreçleri, anında Job Board kimlikleri, iptal yükseltmesi ve yeniden başlatma uzlaştırması                                                   |
| **Yerleşik MCP'ler**                      | agentmemory, codegraph, context7, websearch/keenable/youdotcom ve github/grep_app                                                                            |
| **Python Araçları**                       | Mevcut bir projenin `.venv` ortamını değiştirmeden kalıcı ajan tabanı ve isteğe bağlı proje katmanları                                                       |
| **Belge ve Web Araçları**                 | MarkItDown dönüştürme, OfficeCLI belgeleri ve Playwright veri kazıma (scraping)                                                                              |
| **Kod Zekâsı**                            | Paylaşılan yerel `lsp` aracı (Codex: `mcp__lsp__lsp`), önizleme öncelikli düzenleme, MCP üzerinden codegraph ve grep yedekli AST tabanlı arama/yeniden yazma |
| **Hyperplan ve Refactor**                 | 0-3 yararlı bağımsız reviewer ile riske uyarlanmış plan incelemesi ve kanıta bağlı davranış koruyucu refactoring                                             |

## Python Ortamları

Kalıcı ajan tabanında yalnızca `jinja2` otomatik olarak hazırlanır. MarkItDown ve Playwright gibi isteğe bağlı Python araçları, ilgili beceriler ihtiyaç duyduğunda **isteğe bağlı olarak** kurulur; otomatik kurulumun parçası değildir. Proje bağımlılıkları isteğe bağlı bir katman (overlay) kullanır ve hiçbir zaman mevcut bir projenin `.venv` ortamını değiştirmeyi gerektirmez.

Ortam seçimi, platformlar arası yollar ve CLI talimatları için `agents-python-tools` becerisini kullanın. Proje komutları bu depoda `packages/core/hooks/project-venv.js` tarafından uygulanır. Ne taban ne de proje ortamı otomatik olarak silinir.

Taban ortamı, sürüm yöneticisi sarmalayıcısı yerine somut yorumlayıcıdan oluşturulur; böylece bir nix/Homebrew yükseltmesi mevcut bir ortamı sessizce başka bir Python'a yönlendiremez. Bu zaten olmuşsa, Python kullanan bir sonraki istek yorumlayıcı bağlantısını `pyvenv.cfg` temelinde yerinde onarır; onaramıyorsa yalnızca `No module named pip` demek yerine tam yeniden oluşturma komutunu döndürür. `omagents-pi-doctor` aynı sapmayı bildirir. Pi açılışta da sessizdir: bozulmuş bir durum (bellekteki Job Board, başarısız bir skill veya MCP sunucusu, Python hazırlığı) yalnızca `omagents` alt bilgi (footer) etiketi ve `/ps` içinde görünür, TUI üzerine satır yazmaz.

## Döngü Mühendisliği ve Derin Araştırma

Küçük ve sınırları belirli görevler doğrudan yürütülür. Deep Research, run kapsamlı kuyruklar kullanır; kod bakımı değişiklik modları ise yalnızca doğrulanmış plan gerçekten büyük bir campaign için `plan.campaign.required` ayarını yaptığında kalıcı batch oluşturur. Kuyruk durumu `.omagents/loops/<skill>/tasks.json` içinde bağlam temizlendikten sonra da korunur. `init` yalnızca yeni kuyruk oluşturur ve mevcut kuyruğun üzerine yazmayı reddeder; `ensure --plan`, devamı kesin plan baytlarına bağlarken mevcut sonuçları sıfırlamaz. `maxAttempts` tükendiğinde kullanıcı incelemesi ve artırım yapılana kadar yeni seçim durur; `maxTasks` ise yalnızca sonradan eklenen satırları sınırlar ve her iki sınırda da tamamlanmış kanıtlar korunur. `next` satırı yalnızca okur ve claim etmez, bu nedenle güvenilir değişiklik batch'leri proje kökü bazında seri yürütülür.

Yapılandırılmış hatalar `transient`, `permanent`, `interrupted` ve `cancelled` olarak ayrılır; yalnızca yeni bir hipotez veya kanıt içeren transient hatalar yeniden kuyruğa girer ve yinelenen hata key'i ilerleme göstermeyen denemeleri erken engeller. Eski metin hataları da toplam üç başarısızlık sonrasında blocked olur. `complete --evidence`; kesin plan kimliği, eşleşen sonuç baytları ve aynı işlemde doğrulanmış kanıt gerektirir. `status --json`, `noPending`, `allRowsCompleted` ve `allRowsVerified` durumlarını ayırır: boş kuyruk, blocked satırlar veya `next = null` başarı değildir; başarılı bir kanıt campaign'i için `allRowsVerified: true` gerekir. Paylaşılan kod bakımı araçları tipli findings kayıtlarını doğrular, bildirilen kontrolleri tam argv ile çalıştırır, günlükleri ve hash değerlerini korur ve sonuçları fail-closed olarak işler. Yalnızca lint kanıtı, davranışın korunduğunu kanıtlamaz.

Derin Araştırma (Deep Research), `--workspace <dir>` parametresini yalnızca genel çıktılar için kullanır. Planlar, ham bulgular, kontrol noktaları, türetilmiş yapıtlar, kaynakça bilgileri ve çalıştırmaya özel kuyruklar `.omagents/deep-research/<run-id>/` altında tutulur. Yeni çalıştırmalar bu dahili durumu içerecek bir çalışma alanını reddeder; eski çalışma alanları otomatik taşıma olmadan okunabilir ve devam ettirilebilir kalır. Jinja2 şablonları `packages/core/skills/deep-research/templates/` içinde yer alır; kök dizinde bir `templates/` klasörü yoktur.

### Uyarlanabilir Research Modları ve Kanıt

`--mode auto`, açık `quick`/`brief`/`simple`/`fact[-\s]?check` istekleri için `quick`, açık `deep dive`/`exhaustive`/`comprehensive`/`multi[-\s]round`/`full research` istekleri için `deep` modunu seçer; diğer durumlarda `standard` kullanılır. Açıkça belirtilen mod her zaman önceliklidir. Tüm modların doğrulanan katı bütçeleri vardır:

| Bütçe                                | `quick` | `standard` |  `deep` |
| :----------------------------------- | ------: | ---------: | ------: |
| Items / başlangıç task'ları          |   1 / 1 |      6 / 6 | 24 / 24 |
| Task başına sources                  |       2 |          4 |       8 |
| Eşzamanlı children                   |       1 |          3 |       6 |
| Task başına search / fetch çağrıları |   3 / 2 |      8 / 6 | 16 / 12 |
| Kanıt assignment'ı başına saniye     |     300 |      1.800 |   7.200 |
| Varsayılan gap rounds                |       0 |          1 |       3 |

Landscape discovery ve geçerli yıl arama rehberliği yalnızca sorgu discovery veya güncellik gerektirdiğinde çalışır; quick discovery'yi asla otomatik başlatmaz. `--discover` discovery'yi zorlar, `--skip-pre-research` ise bastırır. Kararlı tarihsel veya mimari sorulara otomatik yıl filtresi eklenmez.

Dispatch lease; task, attempt, dispatch ve yerel job kimliğini korur. Böylece devam ettirme mevcut lease'i döndürür ve yinelenen işi yeniden dispatch etmez. Yalnızca gözlemlenen yetkili `failed`, `interrupted` veya `cancelled` sonucu, yeni bir dispatch ID ve artırılmış attempt ile açıkça requeue edilebilir; `completed` ve `no_evidence` başarısız iş olarak requeue edilemez.

Bir task yalnızca kaynakla desteklenen kullanılabilir kanıtla veya attempted queries, bir neden ve bütçe içinde doğrulanmış search/fetch/elapsed `usage` içeren açık bir `no_evidence` sonucuyla tamamlanır. Deterministik audit, synthesis öncesinde kanıtı denetler; son doğrulama ise synthesis sonrasında citations, zorunlu sections, chart blocks ve checkpoint/run kimliğini denetler. Anlamsal çelişkileri, kaynak bağımsızlığını ve ek gap'leri dize karşılaştırması değil, üst model değerlendirir.

### Güvenilen Research dispatch

Pi ayrıca güvenilen research yolunu yerel araçlar olarak sunar: `research_create_run` geçerli proje kökü içinde tam bir run kimliği kaydeder, `research_seal_run` kurallı plan baytlarını mühürler, `research_dispatch` anahtarlı bir arka plan alt sürecinde tek bir değişmez action başlatır ve `research_status` iş başlatmadan kayıt ile attempt durumunu okur. Completion export, güvenilen alımdan önce findings ve kanıtı yeniden doğrular ve deterministik bir artifact kimliğiyle türlendirilmiş sonuç kaydeder; yinelenen dispatch özgün attempt'i yeniden kullanır ve yalnızca yetkili terminal sonuç yeni bir generation açar. OpenCode ve DSH, `research_dispatch` aracını yalnızca açık bir `unsupported` yeteneği olarak sunar; çünkü model tarafından çağrılan subagent yüzeyleri kalıcı başlatma öncesi bariyeri kanıtlayamaz. Yukarıdaki normal deep-research akışı değişmez.

Güvenilen kayıtlı okumalar, kanıt ve mühürlenmiş plan baytlarını descriptor-göreli ata okumalarıyla sabitlediğinde yalnızca Linux'ta çalışır: JavaScript okuyucusu Linux `/proc/self/fd` gerektirir ve Python kayıtlı okumaları ata sabitlemesi mümkün olmadığında (Windows dahil) kapalı başarısız olur. Bu nedenle macOS ve Windows'ta güvenilen kayıtlı yol `unsupported` döndürür; kayıt/status mevcut durumu bildirebilir, ancak sabitlenmiş okuma gerektiren completion alımı kullanılamaz. Kayıtlı olmayan eski deep-research tek FD geri dönüşünü korur ve değişmez.

### Board sahipliği ve kapsamlı sonuçlar

Board sahipliği profil genelinde değil, süreç veya parent Session düzeyinde ayrıdır. OpenCode V2 ve DSH, süreç içi bellekte bir Core `JobBoard` kullanır; eski depolamanın bozuk olması yerel `subagent`/`subagent_fork` kullanımını engellemez. DSH Remote ve React wire davranışı korunur. Pi her parent Session'ın olaylarını `<config-dir>/omagents/sessions/<parentSessionId>/board.jsonl` içine yazar; alt oturumlar ve transcript'ler de aynı Session dizinindedir. Aynı Session'ı açan ikinci canlı Pi süreci salt okunurdur; ölü veya okunamayan kilit otomatik olarak devralınır. Yazılamayan config dizininde kalıcı continuation olmayan bellek içi Board kullanılır. Başlangıç uzlaştırması Session içinde Fail-Open'dır: canlı PID'si olmayan işler `interrupted` olur, terminal işler yeniden running olmaz ve queued prompt yeniden oynatılmaz. Board Service, profile tenure, `recovery_required` onarım akışı veya eski dosyaların çevrimiçi taşınması yoktur. Research'ün run kapsamlı sealed plan ve yetki sınırları korunur.

## Beceriler ve MCP Sunucuları

16 OmAgents becerisi şunlardır:

`deep-research`, `privilege-escalation`, `agents-python-tools`, `markitdown-converter`, `officecli`, `playwright-web-scraping`, `init-deep`, `remove-ai-slops`, `remove-deadcode`, `github-triage`, `tech-debt-audit`, `ast-grep`, `work-with-pr`, `pre-publish-review`, `hyperplan` ve `refactor`.

Tanılamada deterministik bağımsız doctor/health CLI'leri kullanılır: OpenCode için `omagents-doctor`, Codex için `omagents-codex-doctor`, DSH için `omagents-dsh-doctor` ve Pi için `omagents-pi-doctor`. Varsayılan olarak salt okunur ve çevrimdışıdırlar; `--json` yapılandırılmış sağlık çıktısı üretir, DSH ayrıca dışa aktarılmış yerel sağlık için `--runtime-health <path>` kabul eder. Her raporun `health` eşlemesi `ready`/`degraded`/`unknown` durumlarını kullanır ve tanılamalar yalnızca sınırlı `code`/`reason`/`remediation` alanlarını taşır. Kanıtlanmamış capability'ler `unknown` kalır; health/doctor metninden fiziksel yollar, URI'ler ve kimlik bilgisi değerleri çıkarılır. Pi aynı eşlemeyi `parallel_status` ile sunar, DSH de bunu `parallel_status` ve `/ps` içinde sunar. Model tarafından çağrılabilen bir tanılama becerisi gerekmez. Yerel arka plan yürütme, `/ps`, `parallel_status`, `cancel_task`, paylaşılan `lsp` aracı ve MCP üzerinden codegraph, özel bir yönlendirme becerisi olmadan doğrudan kullanılabilir.

Superpowers, 15 ek süreç becerisi sunar. Core; kontrol akışının farklılaştığı yerlerde ortama özel tam geçersiz kılmalar kullanarak paylaşılan becerileri `opencode-v1`, `opencode-v2`, `codex`, `dsh` ve `pi` için işler. Superpowers becerileri için her `docs/superpowers` dokümantasyon kökü, sonraki tüm dizinler korunarak `docs` olarak işlenir (örneğin `docs/specs/` ve `docs/plans/`). İşlenen her Superpowers becerisine bir dokümantasyon yolu notu da eklenir: düzleştirme öncesi eski dizin ağacı salt okunur geçmiş sayılır ve yeni belgeler her zaman düzleştirilmiş `docs/` yollarına yazılır. Mevcut belgeler asla otomatik olarak yeni yapıya geçirilmez, taşınmaz veya silinmez. OpenCode V2, DSH ve Pi, `background` argümanı olmadan yerel `subagent` semantiğini kullanır.

<!-- prettier-ignore -->
| MCP                   | Tür                                           | Davranış                                                                                                             |
| :-------------------- | :-------------------------------------------- | :------------------------------------------------------------------------------------------------------------------- |
| `agentmemory`         | Yerel                                         | Oturum belleği ve denetim                                                                                            |
| `codegraph`           | Yerel                                         | Kod tabanı sembol grafiği ve keşif                                                                                   |
| `context7`            | Yerel                                         | `@upstash/context7-mcp` üzerinden dokümantasyon araması                                                              |
| `websearch`           | `auto` modunda yerel; açık `exa` modunda uzak | Otomatik `Exa → Keenable → You.com` Proxy veya `EXA_API_KEY` ile anonim/kimlik doğrulamalı doğrudan barındırılan Exa |
| `keenable` | Uzak                                          | `keenable` sağlayıcısı ile anahtarlı özel MCP veya anahtarsız genel uç nokta                                         |
| `youdotcom`           | Uzak                                          | `youcom` sağlayıcısı ile anahtarlı `https://api.you.com/mcp` veya anahtarsız `https://api.you.com/mcp/free`          |
| `github` / `grep_app` | Uzak                                          | Token ile GitHub Copilot MCP; aksi hâlde `mcp.grep.app` üzerinden genel kod araması                                  |

Kullanıcı tanımlı MCP yapılandırması, yerleşik kayıtlara göre öncelik alır.

## Arama Sağlayıcıları ve İsteğe Bağlı API Anahtarları

```bash
export OMAGENTS_SEARCH_PROVIDER="auto"  # varsayılan; yalnızca doğrudan sağlayıcı için "exa", "keenable" veya "youcom" kullanın
export EXA_API_KEY="your-exa-key"
export KEENABLE_API_KEY="your-keenable-key"  # isteğe bağlı
export YDC_API_KEY="your-youcom-key"  # isteğe bağlı
export CONTEXT7_API_KEY="your-context7-key"
export GITHUB_TOKEN="your-github-token"
```

- **`OMAGENTS_SEARCH_PROVIDER`**: `auto`, `exa`, `keenable` ve `youcom` değerlerini destekler; ayarlanmadığında veya boş bırakıldığında varsayılan `auto` olur. Kimlik bilgileri sağlayıcıyı değiştirmez ve desteklenmeyen değerler açıkça hata verir.
- **`EXA_API_KEY`**: Barındırılan Exa hizmetinde `x-api-key` üzerinden kimlik doğrulaması yapar; anahtar olmadan da aynı uç nokta anonim olarak çalışır. Bu durum hem otomatik Proxy hem de açık doğrudan Exa kaydı için geçerlidir.
- **`KEENABLE_API_KEY`**: Otomatik yedekleme (fallback) ve açık `keenable` kullanımı için isteğe bağlıdır. Anahtar varken Keenable `X-API-Key` ile `https://api.keenable.ai/mcp` adresini kullanır; anahtar olmadığında anahtarsız `https://api.keenable.ai/mcp-public` uç noktasını kullanır. Genel katman IP başına saatte 1.000 istek ve saniyede 10 istek izni verir; arama sorgularını veya getirilen URL'leri ve prompt'ları, ayrıca IP, kullanıcı aracısı (user agent) ve `X-Keenable-Title` bilgisini günlüğe kaydeder. Codex için yapılandırılmış bir anahtar, Exa'da olduğu gibi `.mcp.json` dosyasına yazılır.
- **`YDC_API_KEY`**: Otomatik yedekleme ve doğrudan kaydı `youdotcom` olarak adlandırılan açık `youcom` kullanımı için isteğe bağlıdır. Anahtar varken You.com `Authorization: Bearer <YDC_API_KEY>` ile `https://api.you.com/mcp` adresini kullanır; anahtar olmadığında Authorization başlığı veya OAuth akışı olmadan anahtarsız `https://api.you.com/mcp/free` uç noktasını kullanır. [Resmî You.com MCP dokümantasyonu](https://you.com/docs/agents/mcp-server#choose-your-setup), anahtarsız uç nokta için **günlük 100 sorgu** belirtir. Anahtarsız kullanım, hesap kimlik bilgisi gerektirmemesi anlamına gelir; anonim ağ trafiği veya sağlayıcı günlüğünün olmaması anlamına gelmez.
- **`CONTEXT7_API_KEY`**: Yerel `@upstash/context7-mcp` sunucusu için isteğe bağlı hız sınırı kimlik bilgileri.
- **`GITHUB_TOKEN`**: GitHub Copilot MCP'yi etkinleştirir. Olmadığında OmAgents, genel kod araması için `mcp.grep.app` kullanır.

`auto` modunda yerel bir `websearch` Arama MCP Proxy'si başlangıçta **Exa → Keenable → You.com** sırasını izler: önce Exa'yı dener; yedeklemeye uygun bir Exa hatasından sonra en fazla bir Keenable denemesi, ardından yedeklemeye uygun bir Keenable hatasından sonra en fazla bir You.com denemesi yapar. Yedeklemeye uygun bir Exa hatasından sonra aynı Proxy süreci, o süreci paylaşan diğer oturumlardan gelen çağrılar da dâhil olmak üzere sonraki her çağrı için **Keenable → You.com → Exa** sırasını kullanır. Proxy'yi yeniden oluşturmak (genellikle ortam hizmetini yeniden başlatarak) başlangıç sırasını geri yükler; bu durum yalnızca bellekte tutulur ve bekleme süresi (cooldown) yoktur. Başarılı boş sonuçlar, kimlik doğrulama veya izin hataları, geçersiz parametreler, yeniden denenemez açık hatalar ve çağıran iptalleri hiçbir zaman yedeklemeye geçmez veya sırayı değiştirmez. Her sağlayıcı, tembel başlatma (lazy initialization) ve araç çağrısı dâhil olmak üzere arka uç denemesi başına 30 saniyelik sınırla çağrı başına en fazla bir deneme alır. Dolayısıyla tam üç denemelik bir çağrının, küçük yerel işlem süresi hariç yaklaşık 90 saniyelik bir arka uç üst sınırı vardır.

Proxy, genel `search` ve `fetch` araçlarını sunar; `fetch` tam olarak bir adet `http` veya `https` URL'si kabul eder. OpenCode 1.x bunları `websearch_search` ve `websearch_fetch` olarak adlandırır; OpenCode 2.x, MCP araçlarını Code Mode üzerinden `tools.<server>.<tool>` biçiminde sunduğundan bunlar `tools.websearch.search` ve `tools.websearch.fetch` olarak görünür; Codex ve DSH ise `mcp__websearch__search` ve `mcp__websearch__fetch` olarak adlandırır. Açık `exa`, `keenable` ve `youcom` seçenekleri doğrudan kayıtlarını ve yerel sağlayıcı araç adlarını korur; doğrudan You.com, `you-search` ve `you-extract` ile `youdotcom` kullanır (OpenCode 2.x Code Mode altında bunlar `tools.youdotcom.you-search` ve `tools.youdotcom.you-extract` olur).

Bir You.com denemesinde genel `search`, `you-search` ile eşlenir: `query` değerini değiştirmeden iletir ve `maxResults` değerini `count` ile eşler (varsayılan 10, aralık 1–50). Genel `fetch` ise anahtarlı/anahtarsız ortak alt kümeyi kullanarak `you-extract` aracına yalnızca `url` parametresini geçirir. You.com'un `objective` veya `maxCharacters` için doğrudan bir karşılığı yoktur; Proxy, yerel sorgu yeniden yazma veya yanıt kırpma yapmadan yalnızca o deneme için bunları çıkarır. Exa ve Keenable başarı meta verileri değişmeden kalır. İki uygun hatadan sonra gerçekleşen bir You.com başarısı `provider: "youcom"` bildirir, ilk hata için `fallback` bilgisini korur ve sıralı `fallbacks` meta verisinin yanı sıra önceki her uygun hata için okunabilir bir `Fallback` satırı ekler.

**Yerleşik OpenCode websearch aracı:** OpenCode 2.x ayrıca adı Proxy'nin yönlendirdiği araçlara (OpenCode 1.x'te `websearch_search` ve `websearch_fetch`, OpenCode 2.x'te `tools.websearch.search` ve `tools.websearch.fetch`) yakın olan kendi `websearch` aracını içerir; ajanlar yanlış olanı seçebilir ve yerleşik araçta OmAgents yük devretme (failover) desteği yoktur. Bu nedenle kurulum aracı, çözümlenen `opencode.json` dosyasında bu anahtar yoksa `"websearch": false` yazar ve yerleşik aracı kaldırarak yalnızca Proxy'nin yönlendirdiği araçların web araması olarak kalmasını sağlar. Açıkça tanımlanmış bir `websearch` değeri hiçbir zaman üzerine yazılmaz, `--keep-websearch` bu varsayılanı atlar ve anahtarı silmek (veya kendiniz tekrar ayarlamak) yeniden başlatma sonrasında yerleşik aracı geri yükler. OpenCode 1.x sürümünde yerleşik websearch aracı yoktur, bu yüzden ayar orada etkisizdir. OpenCode'un `webfetch` aracı bundan etkilenmez.

**Gizlilik ve kapsam dışı bırakma (opt-out):** Otomatik yedekleme aynı arama sorgusunu veya isteğe bağlı `objective` bilgisini Exa, Keenable ve You.com'a iletebilir. Özellikle yedeklemeye uygun bir Exa hatası, aynı arama sorgusunu Keenable'a gönderebilir (Keenable anahtarı yapılandırılmamışsa genel katman günlüğü de dâhil); uygun bir Keenable hatası ise sorguyu You.com'a gönderebilir. You.com `objective` değerini yerel bir argüman olarak almaz ancak önceki sağlayıcılar almış olabilir. Doğrudan Exa davranışını korumak ve otomatik yedeklemeyi önlemek için açıkça `exa` seçin; açık `keenable` ve `youcom` da Proxy'yi atlayan tek sağlayıcılı kapsam dışı bırakma seçenekleridir. Yalnızca yerleşik Proxy üzerinden yapılan çağrılar bu yük devretme garantisine sahiptir: yerel ortam web araçları bunun dışındadır (eklenti bunları çalışma zamanında devre dışı bırakamaz; OpenCode için kurulum aracı bunun yerine yukarıda açıklandığı gibi yerleşik `websearch` aracını araç setinden kaldırır) ve kullanıcı tanımlı bir `websearch` veya `youdotcom` MCP sunucusu kullanıcıya ait kalır, öncelik alır ve sarmalanmaz.

**Codex kurulum zamanlaması:** Codex, kurulum aracı çalıştırıldığında sağlayıcı ve kimlik bilgisi yapılandırmasının anlık görüntüsünü alır. Kurulumdan önce ortam değişkenlerini ayarlayın. `YDC_API_KEY` dâhil olmak üzere sağlayıcıyı veya anahtarları değiştirdikten sonra kurulum aracını yeniden çalıştırın—örneğin `OMAGENTS_SEARCH_PROVIDER="keenable" npx @omagents/omagents-codex`—ardından Codex'i o ortamla yeniden başlatın. Yeniden kurulum, kopyalanan Proxy'yi yeniler ve eski sağlayıcı girişleri ile kimlik bilgilerini değiştirir.

Codex için Bearer ortam yönlendirmesi MCP sunucu sahibine göre kapsamlandırılır: `github`, `bearer_token_env_var = "GITHUB_TOKEN"` kullanırken doğrudan `youdotcom`, Bearer gizli anahtarını serileştirmek yerine `bearer_token_env_var = "YDC_API_KEY"` kullanır. Otomatik yerel Proxy için yapılandırılmış `YDC_API_KEY`, `.mcp.json` içinde bir stdio `env` değeri olarak kalır. Codex eklentisinin `.mcp.json` sözleşmesinde Exa'nın `x-api-key`, Keenable'ın `X-API-Key` veya Context7'nin stdio `env` değerleri için eşdeğer bir yönlendirme yoktur; bu nedenle yapılandırılmış Exa, Keenable ve Context7 değerleri o dosyaya yazılır. POSIX izin modlarını destekleyen platformlarda kurulum aracı `0700` moduyla özel dizinler oluşturur ve `.mcp.json` dosyasını `0600` moduyla yazar veya yeniden yazar.

## OpenCode V2 Job Board Teslimatı

OpenCode V2, sezgisel boşta kalma onayına kadar `pending` ve daha önce `injected` olan sonuçları birincil bağlamlarda teslim edilebilir tutar; bu nedenle onaylanmamış bir sonuç birincil bağlamlar arasında yinelenebilir. Gerçek geç sonuç/hata geri doldurması, onaydan sonra bile bildirimi yeniden açar. Teslimat en iyi çaba (best-effort) esasına dayanır: çökme veya teslimatın belirsiz kaldığı diğer durumlarda yinelenen bildirimler oluşabilir; onay, modelin içeriği anladığını veya exactly-once (tam olarak bir kez) teslimatı kanıtlamaz. `parallel_status`, tutulan tüm kayıtların yetkili ve eksiksiz okumasıdır; istem önizlemesi bunun yerine geçmez.

## DSH Job Board Davranışı

DSH paketi yalnızca becerilerden oluşan bir eklenti değil, eksiksiz bir Host ve Web Client kurar. Web Job Board, sürümlenmiş tam set Remote çerçevelerini tüketir, yeniden bağlanma sonrasında temiz bir başlangıç çizgisiyle başlar ve çalışan işleri periyodik olarak yoklamaz (polling yapmaz). Tümü/çalışan/dikkat gerektiren/biten filtreleri, sonuç ve hata ayrıntıları, bildirim durumu, iptal onayı, bayat/izin/düşürülmüş (stale/permission/degraded) görünümler ve DSH tema entegrasyonu sunar.

İptal kabulü, onaylanmış sonlandırma anlamına gelmez. Yerel kesme işlemi alt ajanın **mevcut turunu** durdurur; ayrıca iptal edilmedikçe **alt görevleri (descendants) devam eder**. **Harici tek seferlik (external one-shot)** çalıştırmalar kalıcı olarak durur ve **devam ettirilemez**. Arayüzde ayrıntıları görüntülemek hiçbir zaman bir model bildirimini onaylamaz (acknowledge etmez).

Yeniden başlatmada DSH boş bir süreç içi Board ile başlar ve yalnızca yeni runtime'ı izler; runtime içinde etkin işleri yetkili ortam durumuyla uzlaştırır. Eksik veya okunamayan çıktılar, yalnızca **yetkili olarak gözlemlenebilir etkin bir çalıştırma olmadığında** `interrupted` durumuna geçer; asla sahte başarı üretilmez. Gözlemlenen **active external** çalıştırma, **soğuk oturum bulunamadı (cold session-not-found)** durumunda `interrupted` olarak yanlış sınıflandırılmak yerine etkin kalır. Uzaktan erişim, etkin DSH profili ve yetkili üst oturum kapsamıyla sınırlıdır. Arayüz, iptal, kurtarma, yetkilendirme, güvenlik ve sorun giderme ayrıntıları için [DSH paket kılavuzuna](packages/dsh/README.md) ve [Job Board kılavuzuna](packages/dsh/docs/job-board.md) bakın.

## Pi Job Board Davranışı

Pi paketi `subagent`, `subagent_fork`, `send_message`, `subagent_log`, `wait_for_jobs`, `parallel_status`, `cancel_task`, `/ps`, `/agents`, `/send` ve `/goal` kaydeder. Her `subagent`, `OMAGENTS_PI_ROLE=subagent` ile bağımsız bir `pi` alt süreci başlatıp hemen döner; böylece tek assistant mesajı birden fazla lane başlatabilir. Kayıtlar `<config-dir>/omagents/sessions/<parentSessionId>/board.jsonl` içindedir; config dizini `PI_CODING_AGENT_DIR` veya `~/.pi/agent` şeklindedir. Kalıcı lane ayrı attempt'lerden oluşur: `send_message` boştaki lane'i sürdürür veya sonraki attempt'i kuyruğa alır, `subagent_fork` yalnızca tamamlanmış üst turları devralır; tur içi steering yoktur. Alt oturumlar `omagents/sessions/<parentSessionId>/subagents/` altında düz metin hassas veri olarak tutulur ve otomatik GC yoktur. Araştırma/degraded Board'lar `pi --mode json -p --no-session` olarak continuation desteklemez.

`subagent_log` sınırlı yetkili kayıtları okur; `/ps <job-id>` lane ayrıntısını, `/ps history <job-id>` transcript katmanını açar. Pin modu yoktur. Düzenleyicinin üzerindeki canlı şerit tek bir soruyu yanıtlar: şu anda ne çalışıyor? 300 ms'den uzun süren üst araç çağrıları ve arka plan lane'leri terminal yüksekliğine göre boyutlandırılan bir şeridi paylaşır (yaklaşık %40, en az dört satır); çalışan satırlar önce gelir, hizalı glyph/ad/geçen süre sütunları, spinner ve kararlı üç nokta kısaltma kullanılır. Çalışan bir `wait_for_jobs` tek bir `N lanes · N running · N done` satırına daralır ve kapsadığı lane satırlarını gizler; araç satırları çağrı biter bitmez kaybolur. Tamamlanan lane'ler yalnızca boş yer varken son tool'u ve son assistant mesajını statik gösterir, ardından Board notu teslim edildikten veya ana oturumda yeni bir tur başladıktan sonra kaldırılır (`/agents` ve `/ps` geçmişi korur). Üst run etkinken araç veya lane satırı görünmüyorsa aynı alanda Pi/OmAgents komutları ve yetenekleri hakkında kısa bir İngilizce `Tip:` satırı gösterilir; ipuçları karıştırılmış sırayla 15 saniyede bir değişir ve art arda tekrarlanmaz. Canlı veya bekleyen etkinlik ipucunu hemen değiştirir, ipuçları model bağlamı üretmez; `agent_settled` widget ve zamanlayıcıyı kaldırır, böylece tamamen boşta kalan oturumda hiçbir şey gösterilmez. Her iki mod da düzenleyicinin üzerinde boş bir ayırıcı satır bırakır. `wait_for_jobs` ve `parallel_status` araç satırları ham sarılmış metin yerine hizalı kompakt tablolar, `└` ipuçları ve asılı girintili genişletme gösterir. `wait_for_jobs` varsayılan 120000 milisaniye bekler ve `settled`, `timeout`, `aborted` veya `no-active` döndürür; `sleep` yoklaması yasaktır. Boştaki TUI ebeveyn wake-on-idle ile tamamlanmayı alabilir, ancak Pi'de acknowledgement sınırı yoktur ve sonuçlar `injected` kalır.

`/goal <task>`, temsilci çalışma talimatlarıyla Session yerelinde katılımsız bir hedefi açıkça başlatır; `/goal status` ve `/goal cancel` ile görüntülenip iptal edilebilir. Tamamlanmamış hedefler `agent_before_settle` sırasında bir denetim istemiyle sürdürülür; en fazla 64 devam hakkı vardır ve aynı ilerlemesiz yanıt tekrarlanırsa durur. Yalnızca son assistant mesajı, ad alanlı işaretlerle hedefi tamamlayabilir, iptal edebilir veya engelleyebilir; araç çıktısı ve kullanıcı metni kabul edilmez. Durdurma hedefi iptal eder; hata sonucu, bütçenin bitmesi ve ilerleme olmaması güvenli biçimde duraklatır; session değişimi ve shutdown hedefi temizler, böylece alt oturumlar ve fork'lar devralmaz. Etkin Board lane'leri varken TUI hedefi, devam bütçesini harcamadan normal şekilde settle olur ve standart wake-on-idle yoluyla devam eder; TUI olmayan beklemeler wait_for_jobs kullanır. Fork sırasında goal kontrol mesajları kaldırılır ve onlara başvuran compaction'lar self-retaining olur. Normal oturumlar otomatik olarak devam etmez.

Gerçek alt süreç sonucu tamamlanmayı belirler. `OMAGENTS_PI_TASK_TIMEOUT_MS` varsayılan bir saattir ve her çıktıda yeniden başlar; zaman aşımı `CHILD_TIMEOUT` kaydedip `SIGTERM`, beş saniye sonra `SIGKILL` gönderir. İptal de `SIGTERM` ile başlar ve alt süreç çıkana kadar `cancelling` kalır. Her parent Session canlı PID `session.lock` kullanır: ikinci canlı süreç salt okunur, ölü kilit otomatik devralınır. Yeniden başlatmada tamamlanmamış ve canlı PID'si olmayan işler `interrupted` olur; queued prompt yeniden oynatılmaz. `parallel_status` yetkili ve eksiksiz okumadır.

## Pi Oturum ve Dosya Geçmişi

Pi, `OMAGENTS_PI_FILE_HISTORY=1` ile konuşma ve dosya geçişlerini birlikte yönetmeyi etkinleştirebilir. Yönetilen `/tree`, `/fork`, `/clone` ve `/resume` hem konuşma konumunu hem Git çalışma ağacı durumunu geri yükler; `/new` yeni bir başlangıç durumu kaydeder. Yalnızca dosya geri yükleme, `/rewind` veya model aracı yoktur. Anlık görüntüler çalışma ağacı başına özel bare Git deposu `<config-dir>/omagents/file-history/<workspace-id>/snapshot.git` altında tutulur; bağlantılar gizli Pi custom entry'lerinde ve fork soy ağacında yaşar. Kullanıcı deposunun HEAD, index, refs, stash ve nesne veritabanı hiçbir zaman değiştirilmez. Depo düz metin hassas yerel veri içerir ve yedek değildir. Geçişler TUI onayı gerektirir; başsız geri yükleme, boş olmayan dosya geri yükleme ile dal özeti, çalışma ağaçları arası resume, alt modüller ve bağlanmamış eski konumlar fail closed olur. Yalnızca insan kullanımına yönelik `omagents-pi-history` CLI, varsayılan dry-run erişilebilirlik GC'si (`--apply --yes` tüm Pi süreçlerinin durdurulduğunun onayını gerektirir), açık `forget` ve recovery inspect/accept/rollback sunar; korunan oturum veya fork'ların başvurduğu anlık görüntüler yalnızca eski oldukları için silinmez.

## Mimari

```text
┌─────────────────────────────────────────────────┐
│ Kullanıcı seçimi katmanı (paketli değil)        │
│ OpenSpec · gstack · özel iş akışları · hiçbiri  │
├─────────────────────────────────────────────────┤
│ Süreç becerileri katmanı (paketli Superpowers)  │
├─────────────────────────────────────────────────┤
│ OmAgents altyapısı ve paylaşılan Core           │
│ Beceriler · MCP · Job Board · araştırma · Python│
├─────────────────────────────────────────────────┤
│ OpenCode · Codex · DeepSeek Harness · Pi        │
└─────────────────────────────────────────────────┘
```

OmAgents zorunlu bir geliştirme metodolojisi değil, altyapı ve rehberli yönlendirme sunar; temsil edilebilen tutarlı işler varsayılan olarak subagent kullanır, küçük ve sınırlı işlemler ise yerel araçları doğrudan kullanır. Superpowers yeniden kullanılabilir süreç becerileri sağlar. OpenSpec ve gstack gibi metodolojiler ayrı kullanıcı seçimleri olarak kalır.

## Geliştirme

Depo; `packages/core`, `packages/opencode`, `packages/codex`, `packages/dsh` ve `packages/pi` paketlerini içeren özel bir npm-workspaces köküdür. Depodaki `.opencode/plugins/index.js` yalnızca bir geliştirme yeniden dışa aktarımıdır; ürün kodu paketlerin içinde yer alır. Derin araştırma şablonları `packages/core/skills/deep-research/templates/` altında kalır.

```bash
# Tüm kök ve çalışma alanı testleri
npm test

# Çevrimdışı yaşam döngüsü değerlendirmesi (core, LSP navigation/recovery veya all)
npm run test:eval -- --suite all

# DSH derleme ve test
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh

# Çevrimdışı cache seal'i doğrula, ardından paketlenmiş yapıt ve tarayıcı akışını doğrula
npm run cache:seal:offline
npm run pack:all
npm run test:packed
npm run test:browser
```

Ağı yalnızca açık hazırlık komutları `npm run cache:seed` ve `npm run browser:install` kullanabilir. `npm run test:packed` mevcut bir çevrimdışı seal gerektirir ve bir bağımlılık veya fingerprint eksikse hemen başarısız olur; `npm run test:browser` yalnızca `OMAGENTS_PLAYWRIGHT_EXECUTABLE` veya önceden hazırlanmış sabit Chromium'u kabul eder.

Her sürüm tek bir hizalanmış sürüm numarası kullanmalı ve beş paketin tamamını şu deterministik sırayla **birlikte derlemeli, test etmeli, paketlemeli ve yayımlamalıdır**:

`@omagents/core → @omagents/omagents → @omagents/omagents-codex → @omagents/omagents-dsh → @omagents/omagents-pi`

Her ortam Core'a bağımlı olduğu için önce Core yayımlanır. Ortamların sıralı olması yalnızca deterministik günlükler ve hata yönetimi içindir; ortamlar arasında birbirine bağımlılık yoktur. Doğrulama gereksinimleri ve mevcut platform/tarayıcı onay kapsamı için [CONTRIBUTING.md](CONTRIBUTING.md) dosyasına bakın.

## Kaldırma

OmAgents paketini kaldırmak veya devre dışı bırakmak için seçtiğiniz ortamın eklenti yönetimini kullanın. DSH için yalın `@omagents/omagents-dsh` Loader satırını devre dışı bırakmak hem Host'u hem de Web Client'ı devre dışı bırakır. Pi için `pi remove @omagents/omagents-pi` komutunu çalıştırın veya `~/.pi/agent/settings.json` dosyasından ilgili girdiyi silin. Core yalnızca kurulu bir ortamın bağımlılığı olarak kalır. Python ortamları otomatik olarak silinmez.

## Lisans

MIT — bkz. [LICENSE](LICENSE).
