# deployer

Tek komutla GitHub reponu Cloudflare Pages üzerinden istediğin domain veya subdomaine bağlayıp yayına alan minimal CLI.

## Kurulum (Linux / macOS)

Tek satırda kur:

```bash
curl -fsSL https://raw.githubusercontent.com/mehmedcelenk/deployer/main/install.sh | bash
```

veya direkt npm ile:

```bash
npm install -g github:mehmedcelenk/deployer
```

## İlk Kurulum

1. [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens) üzerinden şu izinlerle bir token oluştur:
   - **Account:** `Cloudflare Pages: Write`
   - **All zones:** `Zone: Write`, `DNS: Write`
2. Giriş yap:
   ```bash
   deployer login
   ```

## Kullanım

```bash
# Bulunduğun GitHub reposunu seçtiğin domain/subdomaine bağla ve yayınla
deployer

# Ana domain yönetimi
deployer domain add ornek.com
deployer domain list
deployer domain remove ornek.com

# Yayındaki projeleri listele
deployer list
```

- Subdomain alanını boş bırakırsan direkt **kök domainde** (`ornek.com`), isim yazarsan **subdomainde** (`app.ornek.com`) yayınlar.
- Bir kez bağladıktan sonra her `git push` otomatik yayına çıkar.
