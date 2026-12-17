# OmAgents

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-Plugin-blue)](https://opencode.ai)
[![npm version](https://img.shields.io/npm/v/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![npm downloads](https://img.shields.io/npm/dm/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![GitHub stars](https://img.shields.io/github/stars/omagents/omagents?style=social)](https://github.com/omagents/omagents/stargazers)

[English](README.md) | [简体中文](README.zh-cn.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

OmAgents; **OpenCode**, **Codex**, **DeepSeek Harness (DSH)** ve **Pi** için geliştirilmiş çoklu ortam (multi-host) ajan araç setidir. 19 OmAgents becerisi (skill), 15 Superpowers becerisi, MCP sunucuları, yerel arka plan ajanı entegrasyonu, derin araştırma (deep research) ve Python araçlarını bir araya getirir. Paylaşılan Core paketi, durum yönetimini ve ortamdan bağımsız davranışı tutarlı tutar.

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

Kurulumdan sonra ortamı yeniden başlatın. `@omagents/core` bağımlılık olarak otomatik kurulur; **ayrı bir eklenti olarak kurmayın**. Mevcut sürüm adayı beş paketin tamamını **0.21.3** sürümünde hizalar.

Python tabanlı beceriler için PATH üzerinde Python 3.11+ bulunmalıdır. DSH ise Node.js 24.22.3 veya daha yeni bir sürüm (veya 26.13.1+) ile paketin test edilmiş uyumluluk aralığında bir DSH sürümü gerektirir. Pi için Pi 1.10 veya daha yeni bir sürüm gerekir.

### Arama Sağlayıcıları ve İsteğe Bağlı API Anahtarları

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

**Gizlilik ve kapsam dışı bırakma (opt-out):** Otomatik yedekleme aynı arama sorgusunu, isteğe bağlı `objective` bilgisini veya hedef URL'yi Exa, Keenable ve You.com'a iletebilir. Özellikle yedeklemeye uygun bir Exa hatası, aynı arama sorgusunu veya URL'yi Keenable'a gönderebilir (Keenable anahtarı yapılandırılmamışsa genel katman günlüğü de dâhil); uygun bir Keenable hatası ise sorguyu veya URL'yi You.com'a gönderebilir. You.com `objective` değerini yerel bir argüman olarak almaz ancak önceki sağlayıcılar almış olabilir. Doğrudan Exa davranışını korumak ve otomatik yedeklemeyi önlemek için açıkça `exa` seçin; açık `keenable` ve `youcom` da Proxy'yi atlayan tek sağlayıcılı kapsam dışı bırakma seçenekleridir. Yalnızca yerleşik Proxy üzerinden yapılan çağrılar bu yük devretme garantisine sahiptir: yerel ortam web araçları bunun dışındadır (eklenti bunları çalışma zamanında devre dışı bırakamaz; OpenCode için kurulum aracı bunun yerine yukarıda açıklandığı gibi yerleşik `websearch` aracını araç setinden kaldırır) ve kullanıcı tanımlı bir `websearch` veya `youdotcom` MCP sunucusu kullanıcıya ait kalır, öncelik alır ve sarmalanmaz.

**Codex kurulum zamanlaması:** Codex, kurulum aracı çalıştırıldığında sağlayıcı ve kimlik bilgisi yapılandırmasının anlık görüntüsünü alır. Kurulumdan önce ortam değişkenlerini ayarlayın. `YDC_API_KEY` dâhil olmak üzere sağlayıcıyı veya anahtarları değiştirdikten sonra kurulum aracını yeniden çalıştırın—örneğin `OMAGENTS_SEARCH_PROVIDER="keenable" npx @omagents/omagents-codex`—ardından Codex'i o ortamla yeniden başlatın. Yeniden kurulum, kopyalanan Proxy'yi yeniler ve eski sağlayıcı girişleri ile kimlik bilgilerini değiştirir.

Codex için Bearer ortam yönlendirmesi MCP sunucu sahibine göre kapsamlandırılır: `github`, `bearer_token_env_var = "GITHUB_TOKEN"` kullanırken doğrudan `youdotcom`, Bearer gizli anahtarını serileştirmek yerine `bearer_token_env_var = "YDC_API_KEY"` kullanır. Otomatik yerel Proxy için yapılandırılmış `YDC_API_KEY`, `.mcp.json` içinde bir stdio `env` değeri olarak kalır. Codex eklentisinin `.mcp.json` sözleşmesinde Exa'nın `x-api-key`, Keenable'ın `X-API-Key` veya Context7'nin stdio `env` değerleri için eşdeğer bir yönlendirme yoktur; bu nedenle yapılandırılmış Exa, Keenable ve Context7 değerleri o dosyaya yazılır. POSIX izin modlarını destekleyen platformlarda kurulum aracı `0700` moduyla özel dizinler oluşturur ve `.mcp.json` dosyasını `0600` moduyla yazar veya yeniden yazar.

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

## Destek Matrisi

| Ortam veya rol | Paket | Kurulum | Beceriler | Arka plan yürütme ve kurtarma | Yönetim yüzeyi |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **OpenCode 1.x ve OpenCode 2.x** | `@omagents/omagents` | `npx @omagents/omagents` | **34**: 19 OmAgents + 15 Superpowers | V1 `task(background: true)` kullanır; V2 ise her zaman arka planda çalışan yerel `subagent(...)` kullanır. Kalıcı Core Job Board, tamamlanma teslimi ve kurtarma. | `/ps`, `parallel_status`, `cancel_task`, üst bağlam sonuçları ve OpenCode TUI durumu |
| **Codex** | `@omagents/omagents-codex` | `npx @omagents/omagents-codex` | **34**: 19 OmAgents + 15 Superpowers | Codex yerel alt ajanları. OpenCode paralel motoru ve DSH Web Job Board kurulmaz. | Codex yerel arayüzü ve becerileri |
| **DeepSeek Harness (DSH)** | `@omagents/omagents-dsh` | `dsh plugin --profile web add @omagents/omagents-dsh` | **34**: 19 OmAgents + 15 Superpowers | Yerel eşzamansız `subagent` yaşam döngüsü, kalıcı `job-board.json`, iptal, kurtarma, `/ps`, `parallel_status` ve `cancel_task` | Yetkili Remote `watchJobs` akışı ve yerel React Web Job Board |
| **Pi** | `@omagents/omagents-pi` | `npx @omagents/omagents-pi` | **34**: 19 OmAgents + 15 Superpowers | Paylaşılan Core Job Board üzerinden gerçek arka plan `pi` alt oturumları, `job-board.json` içinde kalıcı kayıt, iptal ve yeniden başlatma kurtarması | `/ps`, `parallel_status`, `cancel_task` ve üst bağlam sonuçları |
| **Paylaşılan kütüphane, ortam eklentisi değil** | `@omagents/core` | Otomatik bağımlılık; ayrı kullanıcı kurulumu yok | Paylaşılan beceri tanımları ve Superpowers varlıkları | Ortamdan bağımsız yürütme durumu, kalıcılık, MCP çözümlemesi, araştırma varlıkları ve Python ortamları | Bağımsız arayüz yok |

Tüm ortam paketleri yalnızca hizalanmış Core sürümüne bağımlıdır; hiçbir zaman başka bir ortam paketine bağımlı değildir.

## İstem Önbelleği Uyumluluğu

Önbellekleme, ortamın AI katmanı ve model rotası tarafından sağlanır; OmAgents yalnızca kendi tur başına içeriğinin konumunu denetler. Bu tablo bu yerleşimi kaydeder, ölçülmüş tasarrufu değil.

| Ortam | Token önbelleği optimizasyonu | Tur başına OmAgents içeriği | Yerleşim |
| :--- | :--- | :--- | :--- |
| **OpenCode** | ✅ | Job Board metin part'ı | Son user mesajının başı; önceki geçmiş bayt düzeyinde aynı kalır |
| **DSH** | ✅ | runtime-context anlık görüntüsü (sabit not + Board) | Kendi son user mesajı; yalnızca içerik değiştiğinde işlenir |
| **Pi** | ✅ | Job Board notu | Son user turu içinde veya bir tool sonucundan sonra eklenir |
| **Codex** | — | Yok | Kurulum sırasında üretilen statik skills ve MCP yapılandırması |

✅, OmAgents'in tur başına içeriğinin önbelleğe alınmış geçmiş önekini geçersiz kılmadığını gösterir; önbellek isabet oranı, token veya maliyet tasarrufu garantisi değildir.

## İsteğe Bağlı Yükleme

OmAgents büyük katalogları kalıcı istemde tutmaz. Her zaman yalnızca kompakt yönlendirme sözleşmesi ve güncel Job Board durumu bulunur.

- **Beceriler:** her ortam aynı 34 beceriyi alır. DSH yerel beceri sağlayıcıları, Pi ise `resources_discover` aracılığıyla yerel tembel kataloğunu kaydeder; ikisi de önce her becerinin adını, açıklamasını ve mutlak yolunu sunar, işlenmiş `SKILL.md` gövdesini yalnızca model seçtiğinde yükler. `using-superpowers` iş akışının tamamı kalıcı değildir. Aynı adlı bir beceri daha yüksek öncelikli bir kullanıcı düzeyi beceri dizininde veya güvenilen bir projenin proje düzeyi dizininde zaten varsa Pi, OmAgents kopyasını materialize etmez; böylece beceriyi çakışma uyarısı olmadan korur.
- **MCP araçları:** yerleşik sunucular her ortamın yerel MCP desteğiyle kaydedilir. DSH büyük katalogları (`agentmemory`, `github`) `on-demand` olarak işaretler; bu nedenle şemaları `mcp__<server>__load_tools` çağrılana kadar hiçbir ajanın araç listesinde yer almaz. Küçük ve araştırma açısından kritik sunucular eager kalır. Pi aynı kataloğu `mcp__<server>__<tool>` olarak sunar ve sunucu düzeyinde `exposure` bildirir (iki büyük katalog `deferred`, diğerleri `direct`).
- **Python:** kalıcı taban başlangıçta değil, ilk kullanımda hazırlanır ve yalnızca `jinja2` otomatiktir. DSH, bir beceri gövdesi taban yorumlayıcısına başvurana kadar hazırlığı erteler; Pi ilk oturumda engellemeden başlatır. Proje katmanları yalnızca proje istediğinde oluşturulur.
- **Yönlendirme sözleşmesi:** her sağlayıcı isteğinde kompakt bir Superpowers ve OmAgents sözleşmesi eklenir. Tam beceri gövdelerini yerleştirmeden modeli doğru araca ve beceriye yönlendirir; başka bir Superpowers Pi veya DSH bootstrap işaretçisi zaten varsa OmAgents kendi kopyasını atlar.
- **Pi Job Board:** `subagent` gerçek bir `pi` alt süreci başlatır ve hemen bir Job Board kimliği döndürür. Terminal sonuçlar bir kez `injected` olarak eklenir; Pi'de acknowledgement sınırı yoktur, bu nedenle OmAgents asla `acknowledged` iddiasında bulunmaz.

## Öne Çıkanlar

| Özellik | Sundukları |
| :--- | :--- |
| **Döngü Mühendisliği (Loop Engineering)** | Yinelemeli beceriler için kalıcı görev kuyrukları, yeniden denemeler, doğrulama ve devam ettirilebilir durum |
| **Superpowers** | Beyin fırtınası, TDD, sistematik hata ayıklama, planlar, kod inceleme, worktree'ler ve doğrulama |
| **Derin Araştırma (Deep Research)** | Çok kaynaklı öğe × alan araştırması, boşluk tespiti, kalıcı kanıtlar ve Jinja2 raporları |
| **Paralel Yürütme** | OpenCode, DSH ve Pi üzerinde paylaşılan Core yürütme modeliyle ortamın kendi arka plan ajanları |
| **DSH Web Job Board** | Yerel React filtreleri, ayrıntılar, bildirim durumu, onaylı iptal, yeniden bağlanma ve sağlık görünümleri |
| **Pi Arka Plan Subagent'ları** | Gerçek `pi` alt süreçleri, anında Job Board kimlikleri, iptal yükseltmesi ve yeniden başlatma uzlaştırması |
| **Yerleşik MCP'ler** | agentmemory, codegraph, context7, websearch/keenable/youdotcom ve github/grep_app |
| **Python Araçları** | Mevcut bir projenin `.venv` ortamını değiştirmeden kalıcı ajan tabanı ve isteğe bağlı proje katmanları |
| **Belge ve Web Araçları** | MarkItDown dönüştürme, OfficeCLI belgeleri ve Playwright veri kazıma (scraping) |
| **Kod Zekâsı** | LSP rehberliği ve grep yedekli AST tabanlı arama/yeniden yazma |
| **Hyperplan ve Refactor** | Üç eleştirmenli çekişmeli (adversarial) planlama ve doğrulanmış yinelemeli yeniden düzenleme |

## Python Ortamları

Kalıcı ajan tabanında yalnızca `jinja2` otomatik olarak hazırlanır. MarkItDown ve Playwright gibi isteğe bağlı Python araçları, ilgili beceriler ihtiyaç duyduğunda **isteğe bağlı olarak** kurulur; otomatik kurulumun parçası değildir. Proje bağımlılıkları isteğe bağlı bir katman (overlay) kullanır ve hiçbir zaman mevcut bir projenin `.venv` ortamını değiştirmeyi gerektirmez.

Ortam seçimi, platformlar arası yollar ve CLI talimatları için `agents-python-tools` becerisini kullanın. Proje komutları bu depoda `packages/core/hooks/project-venv.js` tarafından uygulanır. Ne taban ne de proje ortamı otomatik olarak silinir.

## Döngü Mühendisliği ve Derin Araştırma

Döngü tabanlı beceriler her seferinde bir öğe işler ve durumu `.omagents/loops/<skill>/tasks.json` içinde kalıcı olarak saklar. Başarısız görevler engellenmiş (blocked) duruma geçmeden önce en fazla üç kez yeniden denenir. Durum, bağlam temizlense bile korunur; böylece iş akışı baştan başlamak yerine kaldığı yerden devam edebilir.

Derin Araştırma (Deep Research), `--workspace <dir>` parametresini yalnızca genel çıktılar için kullanır. Planlar, ham bulgular, kontrol noktaları, türetilmiş yapıtlar, kaynakça bilgileri ve çalıştırmaya özel kuyruklar `.omagents/deep-research/<run-id>/` altında tutulur. Yeni çalıştırmalar bu dahili durumu içerecek bir çalışma alanını reddeder; eski çalışma alanları otomatik taşıma olmadan okunabilir ve devam ettirilebilir kalır. Jinja2 şablonları `packages/core/skills/deep-research/templates/` içinde yer alır; kök dizinde bir `templates/` klasörü yoktur.

## Beceriler ve MCP Sunucuları

19 OmAgents becerisi şunlardır:

`deep-research`, `parallel-execution`, `privilege-escalation`, `agents-python-tools`, `markitdown-converter`, `officecli`, `playwright-web-scraping`, `init-deep`, `doctor`, `remove-ai-slops`, `remove-deadcode`, `github-triage`, `tech-debt-audit`, `lsp-guide`, `ast-grep`, `work-with-pr`, `pre-publish-review`, `hyperplan` ve `refactor`.

Superpowers, 15 ek süreç becerisi sunar. Core; kontrol akışının farklılaştığı yerlerde ortama özel tam geçersiz kılmalar kullanarak paylaşılan becerileri `opencode-v1`, `opencode-v2`, `codex`, `dsh` ve `pi` için işler. Superpowers becerileri için her `docs/superpowers` dokümantasyon kökü, sonraki tüm dizinler korunarak `docs` olarak işlenir (örneğin `docs/specs/` ve `docs/plans/`). İşlenen her Superpowers becerisine bir dokümantasyon yolu notu da eklenir: düzleştirme öncesi eski dizin ağacı salt okunur geçmiş sayılır ve yeni belgeler her zaman düzleştirilmiş `docs/` yollarına yazılır. Mevcut belgeler asla otomatik olarak taşınmaz, kopyalanmaz veya silinmez. OpenCode V2, DSH ve Pi, `background` argümanı olmadan yerel `subagent` semantiğini kullanır.

| MCP | Tür | Davranış |
| :--- | :--- | :--- |
| `agentmemory` | Yerel | Oturum belleği ve denetim |
| `codegraph` | Yerel | Kod tabanı sembol grafiği ve keşif |
| `context7` | Yerel | `@upstash/context7-mcp` üzerinden dokümantasyon araması |
| `websearch` | `auto` modunda yerel; açık `exa` modunda uzak | Otomatik `Exa → Keenable → You.com` Proxy veya `EXA_API_KEY` ile anonim/kimlik doğrulamalı doğrudan barındırılan Exa |
| `keenable` | Uzak | `keenable` sağlayıcısı ile anahtarlı özel MCP veya anahtarsız genel uç nokta |
| `youdotcom` | Uzak | `youcom` sağlayıcısı ile anahtarlı `https://api.you.com/mcp` veya anahtarsız `https://api.you.com/mcp/free` |
| `github` / `grep_app` | Uzak | Token ile GitHub Copilot MCP; aksi hâlde `mcp.grep.app` üzerinden genel kod araması |

Kullanıcı tanımlı MCP yapılandırması, yerleşik kayıtlara göre öncelik alır.

## OpenCode V2 Job Board Teslimatı

OpenCode V2, sezgisel boşta kalma onayına kadar `pending` ve daha önce `injected` olan sonuçları birincil bağlamlarda teslim edilebilir tutar; bu nedenle onaylanmamış bir sonuç birincil bağlamlar arasında yinelenebilir. Gerçek geç sonuç/hata geri doldurması, onaydan sonra bile bildirimi yeniden açar. Teslimat en iyi çaba (best-effort) esasına dayanır: çökme veya teslimatın belirsiz kaldığı diğer durumlarda yinelenen bildirimler oluşabilir; onay, modelin içeriği anladığını veya exactly-once (tam olarak bir kez) teslimatı kanıtlamaz. `parallel_status`, tutulan tüm kayıtların yetkili ve eksiksiz okumasıdır; istem önizlemesi bunun yerine geçmez.

## DSH Job Board Davranışı

DSH paketi yalnızca becerilerden oluşan bir eklenti değil, eksiksiz bir Host ve Web Client kurar. Web Job Board, sürümlenmiş tam set Remote çerçevelerini tüketir, yeniden bağlanma sonrasında temiz bir başlangıç çizgisiyle başlar ve çalışan işleri periyodik olarak yoklamaz (polling yapmaz). Tümü/çalışan/dikkat gerektiren/biten filtreleri, sonuç ve hata ayrıntıları, bildirim durumu, iptal onayı, bayat/izin/düşürülmüş (stale/permission/degraded) görünümler ve DSH tema entegrasyonu sunar.

İptal kabulü, onaylanmış sonlandırma anlamına gelmez. Yerel kesme işlemi alt ajanın **mevcut turunu** durdurur; ayrıca iptal edilmedikçe **alt görevleri (descendants) devam eder**. **Harici tek seferlik (external one-shot)** çalıştırmalar kalıcı olarak durur ve **devam ettirilemez**. Arayüzde ayrıntıları görüntülemek hiçbir zaman bir model bildirimini onaylamaz (acknowledge etmez).

Yeniden başlatmada DSH, kalıcı işleri yetkili ortam durumuyla uzlaştırır. Eksik veya okunamayan çıktılar, yalnızca **yetkili olarak gözlemlenebilir etkin bir çalıştırma olmadığında** `interrupted` durumuna geçer; asla sahte başarı üretilmez. Gözlemlenen **active external** çalıştırma, **soğuk oturum bulunamadı (cold session-not-found)** durumunda `interrupted` olarak yanlış sınıflandırılmak yerine etkin kalır. Uzaktan erişim, etkin DSH profili ve yetkili üst oturum kapsamıyla sınırlıdır. Arayüz, iptal, kurtarma, yetkilendirme, güvenlik ve sorun giderme ayrıntıları için [DSH paket kılavuzuna](packages/dsh/README.md) ve [Job Board kılavuzuna](packages/dsh/docs/job-board.md) bakın.

## Pi Job Board Davranışı

Pi paketi `subagent`, `parallel_status`, `cancel_task` ve `/ps` kaydeder. Her `subagent` çağrısı `OMAGENTS_PI_ROLE=subagent` ile bağımsız bir `pi` alt süreci başlatır ve hemen döner; böylece tek bir assistant mesajı birden fazla lane başlatabilir. Kayıtlar `<config-dir>/omagents/job-board.json` altında saklanır; config dizini `PI_CODING_AGENT_DIR` veya `~/.pi/agent` şeklindedir.

Tamamlanma ve hata, alt sürecin sonucuyla belirlenir; asla hareketsizlikten çıkarılmaz. Bir alt süreç `OMAGENTS_PI_TASK_TIMEOUT_MS` (varsayılan bir saat; sıfır veya negatif devre dışı bırakır) içinde sonuç üretmezse `CHILD_TIMEOUT` ile başarısız olur: son tarih `SIGTERM` gönderip hatayı kaydeder, beş saniye sonra `SIGKILL` gelir. İptal `SIGTERM` gönderir, beş saniye sonra `SIGKILL` seviyesine yükselir ve alt süreç çıkana kadar `cancelling` durumunda kalır. Her profile için tek bir kalıcı yazıcı vardır: Job Board açılırken `omagents/job-board.lock` alınır ve ikinci canlı Pi süreci yalnızca kendi işleri için bellekte bir Board tutar, profile dosyasını uzlaştırmaz veya üzerine yazmaz; kilidin sahibi yoksa devralınır. Kilit atomik olarak yayınlanır; config dizini yazılamıyorsa aynı bellekteki Board'a geri dönülür. Üst sürecin yeniden başlatılması tamamlanmamış işleri `interrupted` olarak uzlaştırır; OmAgents eski bir sürece asla yeniden bağlanmaz veya başarı çıkarsamaz. Pi'de acknowledgement sınırı yoktur; terminal sonuçlar bir kez eklenir ve `injected` kalır. `parallel_status` yetkili ve eksiksiz okumadır.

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

OmAgents zorunlu bir geliştirme metodolojisi değil, altyapı sunar. Superpowers yeniden kullanılabilir süreç becerileri sağlar. OpenSpec ve gstack gibi metodolojiler ayrı kullanıcı seçimleri olarak kalır.

## Geliştirme

Depo; `packages/core`, `packages/opencode`, `packages/codex`, `packages/dsh` ve `packages/pi` paketlerini içeren özel bir npm-workspaces köküdür. Depodaki `.opencode/plugins/index.js` yalnızca bir geliştirme yeniden dışa aktarımıdır; ürün kodu paketlerin içinde yer alır. Derin araştırma şablonları `packages/core/skills/deep-research/templates/` altında kalır.

```bash
# Tüm kök ve çalışma alanı testleri
npm test

# DSH derleme ve test
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh

# Paketlenmiş yapıt ve tarayıcı doğrulaması
npm run pack:all
npm run test:packed
npm run test:browser
```

Her sürüm tek bir hizalanmış sürüm numarası kullanmalı ve beş paketin tamamını şu deterministik sırayla **birlikte derlemeli, test etmeli, paketlemeli ve yayımlamalıdır**:

`@omagents/core → @omagents/omagents → @omagents/omagents-codex → @omagents/omagents-dsh → @omagents/omagents-pi`

Her ortam Core'a bağımlı olduğu için önce Core yayımlanır. Ortamların sıralı olması yalnızca deterministik günlükler ve hata yönetimi içindir; ortamlar arasında birbirine bağımlılık yoktur. Doğrulama gereksinimleri ve mevcut platform/tarayıcı onay kapsamı için [CONTRIBUTING.md](CONTRIBUTING.md) dosyasına bakın.

## Kaldırma

OmAgents paketini kaldırmak veya devre dışı bırakmak için seçtiğiniz ortamın eklenti yönetimini kullanın. DSH için yalın `@omagents/omagents-dsh` Loader satırını devre dışı bırakmak hem Host'u hem de Web Client'ı devre dışı bırakır. Pi için `pi remove @omagents/omagents-pi` komutunu çalıştırın veya `~/.pi/agent/settings.json` dosyasından ilgili girdiyi silin. Core yalnızca kurulu bir ortamın bağımlılığı olarak kalır. Python ortamları otomatik olarak silinmez.

## Lisans

MIT — bkz. [LICENSE](LICENSE).
