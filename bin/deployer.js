#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_ENV = path.resolve(__dirname, "..", ".env");
const USER_ENV = path.join(os.homedir(), ".config", "deployer", ".env");

function loadEnvFile(p) {
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnvFile(LOCAL_ENV);
loadEnvFile(USER_ENV);

function getCreds() {
  const token = process.env.CF_API_TOKEN;
  const accId = process.env.CF_ACCOUNT_ID;
  if (!token || !accId) {
    console.error("Hata: Cloudflare bilgisi yok. Önce 'deployer login' çalıştır.");
    process.exit(1);
  }
  return { token, accId };
}

async function cmdLogin() {
  const rl = createInterface({ input, output });
  try {
    const token = (await rl.question("Cloudflare API Token: ")).trim();
    const accId = (await rl.question("Cloudflare Account ID: ")).trim();
    if (!token || !accId) throw new Error("Token ve Account ID boş olamaz.");
    fs.mkdirSync(path.dirname(USER_ENV), { recursive: true });
    fs.writeFileSync(USER_ENV, `CF_API_TOKEN=${token}\nCF_ACCOUNT_ID=${accId}\n`, { mode: 0o600 });
    console.log(`✓ Kaydedildi: ${USER_ENV}`);
  } finally {
    rl.close();
  }
}

async function cf(endpoint, opts = {}) {
  const { token } = getCreds();
  const res = await fetch("https://api.cloudflare.com/client/v4" + endpoint, {
    ...opts,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
  });
  const data = await res.json();
  if (!data.success) {
    const msg = (data.errors || []).map((e) => `${e.code}: ${e.message}`).join("; ") || res.statusText;
    throw new Error(msg);
  }
  return data.result;
}

function getGitInfo() {
  try {
    const remote = execSync("git remote get-url origin", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const branch = execSync("git rev-parse --abbrev-ref HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const m = remote.match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/i);
    if (!m) return { remote, branch, owner: null, repo: null };
    return { remote, branch, owner: m[1], repo: m[2] };
  } catch {
    return null;
  }
}

function guessBuildConfig() {
  const pkgPath = path.resolve(process.cwd(), "package.json");
  if (!fs.existsSync(pkgPath)) return { cmd: "", dir: "." };
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const hasBuild = Boolean(pkg.scripts?.build);
    if (deps.vite || deps.astro) return { cmd: hasBuild ? "npm run build" : "", dir: "dist" };
    if (deps.next) return { cmd: hasBuild ? "npm run build" : "", dir: "out" };
    if (deps["react-scripts"]) return { cmd: "npm run build", dir: "build" };
    return { cmd: hasBuild ? "npm run build" : "", dir: hasBuild ? "dist" : "." };
  } catch {
    return { cmd: "", dir: "." };
  }
}

async function cmdDomainList() {
  const zones = await cf("/zones?per_page=50");
  if (!zones.length) return console.log("Henüz ekli domain yok.");
  console.log("\nAna Domainler:");
  for (const z of zones) {
    const ns = z.status !== "active" ? `  (NS: ${z.name_servers.join(", ")})` : "";
    console.log(`  • ${z.name}  [${z.status}]${ns}`);
  }
  console.log("");
}

async function cmdDomainAdd(domain) {
  const { accId: ACC_ID } = getCreds();
  if (!domain) return console.error("Kullanım: deployer domain add <domain.com>");
  const z = await cf("/zones", {
    method: "POST",
    body: JSON.stringify({ name: domain.trim().toLowerCase(), account: { id: ACC_ID }, type: "full" }),
  });
  console.log(`\n✓ ${z.name} Cloudflare'e eklendi (durum: ${z.status}).`);
  console.log("Domain sağlayıcında (Name.com vb.) nameserver'ları şunlarla değiştir:");
  for (const ns of z.name_servers) console.log(`  → ${ns}`);
  console.log("");
}

async function cmdDomainRemove(domain) {
  if (!domain) return console.error("Kullanım: deployer domain remove <domain.com>");
  const zones = await cf(`/zones?name=${encodeURIComponent(domain.trim().toLowerCase())}`);
  if (!zones.length) return console.error("Domain bulunamadı: " + domain);
  const rl = createInterface({ input, output });
  const ans = await rl.question(`${domain} Cloudflare'den silinsin mi? (evet/hayır): `);
  rl.close();
  if (ans.trim().toLowerCase() !== "evet") return console.log("İptal edildi.");
  await cf(`/zones/${zones[0].id}`, { method: "DELETE" });
  console.log(`✓ ${domain} silindi.`);
}

async function cmdList() {
  const { accId: ACC_ID } = getCreds();
  const projects = await cf(`/accounts/${ACC_ID}/pages/projects`);
  if (!projects.length) return console.log("Henüz Pages projesi yok.");
  console.log("\nYayındaki Projeler:");
  for (const p of projects) {
    const domains = (p.domains || []).join(", ") || p.subdomain;
    const repo = p.source?.config ? `${p.source.config.owner}/${p.source.config.repo_name}` : "direct";
    console.log(`  • ${p.name}  →  ${domains}  (${repo})`);
  }
  console.log("");
}

async function ensureDnsCname(zoneId, fqdn, target) {
  const existing = await cf(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(fqdn)}`);
  const rec = existing.find((r) => r.type === "CNAME" || r.type === "A" || r.type === "AAAA");
  const payload = { type: "CNAME", name: fqdn, content: target, proxied: true, ttl: 1 };
  if (rec) {
    await cf(`/zones/${zoneId}/dns_records/${rec.id}`, { method: "PUT", body: JSON.stringify(payload) });
  } else {
    await cf(`/zones/${zoneId}/dns_records`, { method: "POST", body: JSON.stringify(payload) });
  }
}

async function cmdDeploy() {
  const { accId: ACC_ID } = getCreds();
  const git = getGitInfo();
  if (!git || !git.owner || !git.repo) {
    console.error("Hata: Bu klasörde GitHub 'origin' remote bulunamadı.");
    process.exit(1);
  }

  const zones = await cf("/zones?per_page=50");
  if (!zones.length) {
    console.error("Önce bir domain ekle: deployer domain add hiyel.studio");
    process.exit(1);
  }

  const rl = createInterface({ input, output });
  try {
    console.log(`\nRepo: ${git.owner}/${git.repo} (branch: ${git.branch})`);
    console.log("\nDomain seç:");
    zones.forEach((z, i) => console.log(`  ${i + 1}) ${z.name} [${z.status}]`));
    const dIdx = await rl.question(`Seçim [1-${zones.length}] (varsayılan 1): `);
    const zone = zones[Math.max(0, (parseInt(dIdx, 10) || 1) - 1)] || zones[0];

    const sub = (await rl.question(`Subdomain (boş = direkt ${zone.name}): `)).trim().toLowerCase();
    const fqdn = sub ? `${sub}.${zone.name}` : zone.name;

    const guess = guessBuildConfig();
    const buildCmd = (await rl.question(`Build komutu [${guess.cmd || "yok"}]: `)).trim() || guess.cmd;
    const outDir = (await rl.question(`Çıktı klasörü [${guess.dir}]: `)).trim() || guess.dir;

    const projectName = fqdn.replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").slice(0, 58);

    console.log(`\n→ Pages projesi hazırlanıyor: ${projectName}...`);
    let project;
    try {
      project = await cf(`/accounts/${ACC_ID}/pages/projects/${projectName}`);
      console.log("  Mevcut proje bulundu, kullanılıyor.");
    } catch {
      project = await cf(`/accounts/${ACC_ID}/pages/projects`, {
        method: "POST",
        body: JSON.stringify({
          name: projectName,
          production_branch: git.branch,
          build_config: {
            build_command: buildCmd,
            destination_dir: outDir,
          },
          source: {
            type: "github",
            config: {
              owner: git.owner,
              repo_name: git.repo,
              production_branch: git.branch,
              pr_comments_enabled: true,
              deployments_enabled: true,
              production_deployments_enabled: true,
            },
          },
        }),
      });
      console.log("  ✓ Proje oluşturuldu ve GitHub'a bağlandı.");
    }

    const pagesTarget = project.subdomain || `${projectName}.pages.dev`;

    console.log(`→ Custom domain bağlanıyor: ${fqdn}...`);
    try {
      await cf(`/accounts/${ACC_ID}/pages/projects/${projectName}/domains`, {
        method: "POST",
        body: JSON.stringify({ name: fqdn }),
      });
    } catch (e) {
      if (!e.message.includes("already")) throw e;
    }

    console.log(`→ DNS CNAME ayarlanıyor: ${fqdn} → ${pagesTarget}...`);
    await ensureDnsCname(zone.id, fqdn, pagesTarget);

    console.log("→ İlk deploy tetikleniyor...");
    try {
      await cf(`/accounts/${ACC_ID}/pages/projects/${projectName}/deployments`, { method: "POST" });
    } catch {
      // GitHub bağlı yeni projede ilk deploy otomatik başlar
    }

    console.log(`\n✓ Hazır! https://${fqdn}`);
    console.log(`  Bundan sonra '${git.branch}' branch'ine her git push otomatik yayınlanacak.\n`);
  } finally {
    rl.close();
  }
}

function help() {
  console.log(`
deployer — Tek komutla Cloudflare Pages + domain/subdomain yayını

Komutlar:
  deployer                       Bulunduğun repoyu seçtiğin domain/subdomaine bağla ve yayınla
  deployer login                 Cloudflare API Token & Account ID kaydet
  deployer list                  Yayındaki projeleri listele
  deployer domain list           Cloudflare'deki ana domainleri listele
  deployer domain add <domain>   Yeni ana domain ekle (nameserver'ları verir)
  deployer domain remove <dom>   Ana domaini kaldır
`);
}

const [, , cmd, sub, arg] = process.argv;
(async () => {
  try {
    if (!cmd || cmd === "deploy") await cmdDeploy();
    else if (cmd === "login") await cmdLogin();
    else if (cmd === "list") await cmdList();
    else if (cmd === "domain" && sub === "list") await cmdDomainList();
    else if (cmd === "domain" && sub === "add") await cmdDomainAdd(arg);
    else if (cmd === "domain" && sub === "remove") await cmdDomainRemove(arg);
    else help();
  } catch (e) {
    console.error("\nHata:", e.message);
    process.exit(1);
  }
})();
