#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CFG_DIR = path.join(os.homedir(), ".config", "deployer");
const LOCAL_ENV = path.resolve(__dirname, "..", ".env");
const USER_ENV = path.join(CFG_DIR, ".env");
const STATE_PATH = path.join(CFG_DIR, "state.json");

const c = {
  b: (s) => `\x1b[1m${s}\x1b[0m`,
  d: (s) => `\x1b[2m${s}\x1b[0m`,
  g: (s) => `\x1b[32m${s}\x1b[0m`,
  r: (s) => `\x1b[31m${s}\x1b[0m`,
  y: (s) => `\x1b[33m${s}\x1b[0m`,
  c: (s) => `\x1b[36m${s}\x1b[0m`,
};

async function spin(label, fn) {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  const isTTY = process.stdout.isTTY;
  let timer;
  if (isTTY) {
    timer = setInterval(() => {
      process.stdout.write(`\r${c.c(frames[i++ % frames.length])} ${label}`);
    }, 80);
  }
  try {
    const res = await fn();
    if (isTTY) {
      clearInterval(timer);
      process.stdout.write(`\r\x1b[K${c.g("✓")} ${label}\n`);
    } else {
      console.log(`✓ ${label}`);
    }
    return res;
  } catch (e) {
    if (isTTY) {
      clearInterval(timer);
      process.stdout.write(`\r\x1b[K${c.r("✗")} ${label}\n`);
    }
    throw e;
  }
}

function loadEnvFile(p) {
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnvFile(LOCAL_ENV);
loadEnvFile(USER_ENV);

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, "utf8")); } catch { return {}; }
}
function writeState(patch) {
  fs.mkdirSync(CFG_DIR, { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify({ ...readState(), ...patch }, null, 2));
}

function getCreds() {
  const token = process.env.CF_API_TOKEN;
  const accId = process.env.CF_ACCOUNT_ID;
  if (!token || !accId) {
    console.error(c.r("✗ Giriş yapılmamış.") + " Önce: " + c.b("deployer login"));
    process.exit(1);
  }
  return { token, accId };
}

async function cf(endpoint, opts = {}) {
  const { token } = getCreds();
  const res = await fetch("https://api.cloudflare.com/client/v4" + endpoint, {
    ...opts,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const data = await res.json();
  if (!data.success) {
    throw new Error((data.errors || []).map((e) => `${e.code}: ${e.message}`).join("; ") || res.statusText);
  }
  return data.result;
}

function getGitInfo() {
  try {
    const remote = execSync("git remote get-url origin", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const branch = execSync("git rev-parse --abbrev-ref HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const m = remote.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i);
    if (!m) return null;
    return { branch, owner: m[1], repo: m[2] };
  } catch {
    return null;
  }
}

function guessBuild() {
  const pkgPath = path.resolve(process.cwd(), "package.json");
  if (!fs.existsSync(pkgPath)) return { cmd: "", dir: "." };
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const hasBuild = Boolean(pkg.scripts?.build);
    if (deps.vite || deps.astro || deps.svelte) return { cmd: hasBuild ? "npm run build" : "", dir: "dist" };
    if (deps.next) return { cmd: hasBuild ? "npm run build" : "", dir: "out" };
    if (deps["react-scripts"]) return { cmd: "npm run build", dir: "build" };
    return { cmd: hasBuild ? "npm run build" : "", dir: hasBuild ? "dist" : "." };
  } catch {
    return { cmd: "", dir: "." };
  }
}

async function cmdLogin() {
  const rl = createInterface({ input, output });
  try {
    const token = (await rl.question("CF API Token: ")).trim();
    const accId = (await rl.question("CF Account ID: ")).trim();
    if (!token || !accId) throw new Error("Token ve Account ID boş olamaz.");
    fs.mkdirSync(CFG_DIR, { recursive: true });
    fs.writeFileSync(USER_ENV, `CF_API_TOKEN=${token}\nCF_ACCOUNT_ID=${accId}\n`, { mode: 0o600 });
    console.log(c.g("✓ Kaydedildi."));
  } finally {
    rl.close();
  }
}

async function cmdDomainList() {
  const zones = await spin("Domainler alınıyor", () => cf("/zones?per_page=50"));
  if (!zones.length) return console.log(c.d("Domain yok."));
  for (const z of zones) {
    const st = z.status === "active" ? c.g("active") : c.y(z.status);
    console.log(`  ${c.b(z.name)} ${st}`);
    if (z.status !== "active") console.log(c.d(`    NS: ${z.name_servers.join(", ")}`));
  }
}

async function cmdDomainAdd(domain) {
  if (!domain) return console.error("Kullanım: deployer domain add <domain>");
  const { accId } = getCreds();
  const z = await spin(`${domain} ekleniyor`, () =>
    cf("/zones", { method: "POST", body: JSON.stringify({ name: domain.trim().toLowerCase(), account: { id: accId }, type: "full" }) })
  );
  console.log(c.d("Nameserver'ları şunlarla değiştir:"));
  for (const ns of z.name_servers) console.log(`  ${c.c("→")} ${ns}`);
}

async function cmdDomainRemove(domain) {
  if (!domain) return console.error("Kullanım: deployer domain remove <domain>");
  const zones = await cf(`/zones?name=${encodeURIComponent(domain.trim().toLowerCase())}`);
  if (!zones.length) throw new Error("Bulunamadı: " + domain);
  const rl = createInterface({ input, output });
  const ans = await rl.question(`${domain} silinsin mi? (e/h): `);
  rl.close();
  if (ans.trim().toLowerCase() !== "e") return console.log(c.d("İptal."));
  await spin(`${domain} siliniyor`, () => cf(`/zones/${zones[0].id}`, { method: "DELETE" }));
}

async function cmdList() {
  const { accId } = getCreds();
  const projects = await spin("Projeler alınıyor", () => cf(`/accounts/${accId}/pages/projects`));
  if (!projects.length) return console.log(c.d("Proje yok."));
  for (const p of projects) {
    const dom = (p.domains || []).find((d) => !d.endsWith(".pages.dev")) || p.subdomain;
    console.log(`  ${c.b(p.name)} ${c.d("→")} ${c.c("https://" + dom)}`);
  }
}

async function ensureDnsCname(zoneId, fqdn, target) {
  const existing = await cf(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(fqdn)}`);
  const rec = existing.find((r) => ["CNAME", "A", "AAAA"].includes(r.type));
  const body = JSON.stringify({ type: "CNAME", name: fqdn, content: target, proxied: true, ttl: 1 });
  if (rec) await cf(`/zones/${zoneId}/dns_records/${rec.id}`, { method: "PUT", body });
  else await cf(`/zones/${zoneId}/dns_records`, { method: "POST", body });
}

function findWranglerConfig() {
  for (const f of ["wrangler.jsonc", "wrangler.json"]) {
    const p = path.resolve(process.cwd(), f);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function stripJsonComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1").replace(/,\s*([}\]])/g, "$1");
}

async function deployWorker(cfgPath, fqdn) {
  let raw = fs.readFileSync(cfgPath, "utf8");
  const cfg = JSON.parse(stripJsonComments(raw));

  // 1) D1 database placeholder ise otomatik oluştur
  for (const db of cfg.d1_databases || []) {
    if (!db.database_id || /^0+(-0+)+$/.test(db.database_id)) {
      const id = await spin(`D1 hazırlanıyor: ${db.database_name}`, async () => {
        let out = "";
        try {
          out = execSync(`npx wrangler d1 create ${db.database_name}`, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        } catch {
          out = execSync(`npx wrangler d1 list --json`, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          const found = JSON.parse(out).find((x) => x.name === db.database_name);
          if (!found) throw new Error("D1 oluşturulamadı: " + db.database_name);
          return found.uuid;
        }
        const m = out.match(/"database_id"\s*:\s*"([0-9a-f-]{36})"/i) || out.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        if (!m) throw new Error("D1 ID okunamadı.");
        return m[1];
      });
      raw = raw.replace(db.database_id, id);
      db.database_id = id;
      fs.writeFileSync(cfgPath, raw);
    }
  }

  // 2) Custom domain route ekle
  const routes = cfg.routes || [];
  if (!routes.some((r) => (typeof r === "string" ? r === fqdn : r.pattern === fqdn))) {
    cfg.routes = [...routes, { pattern: fqdn, custom_domain: true }];
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  }

  // 3) D1 migrations
  for (const db of cfg.d1_databases || []) {
    if (db.migrations_dir && fs.existsSync(path.resolve(process.cwd(), db.migrations_dir))) {
      await spin(`D1 migration: ${db.database_name}`, async () => {
        execSync(`npx wrangler d1 migrations apply ${db.database_name} --remote`, { stdio: "ignore", input: "y\n" });
      });
    }
  }

  // 4) Build + Deploy
  const pkgPath = path.resolve(process.cwd(), "package.json");
  if (fs.existsSync(pkgPath) && JSON.parse(fs.readFileSync(pkgPath, "utf8")).scripts?.build) {
    await spin("Build alınıyor", async () => {
      execSync("npm run build", { stdio: "ignore" });
    });
  }
  await spin(`Worker yayınlanıyor: ${fqdn}`, async () => {
    execSync("npx wrangler deploy", { stdio: "ignore" });
  });

  console.log(`\n${c.g("✓ Yayında:")} ${c.b("https://" + fqdn)}`);
  console.log(c.d("  Worker + D1 + Assets aktif.\n"));
}

async function cmdDeploy(directTarget, customFlag) {
  const { accId } = getCreds();
  const wranglerCfg = findWranglerConfig();
  const git = getGitInfo();
  if (!git && !wranglerCfg) throw new Error("Bu klasörde GitHub reposu veya wrangler.jsonc yok.");

  const zones = await spin("Domainler yükleniyor", () => cf("/zones?per_page=50"));
  if (!zones.length) throw new Error("Önce domain ekle: deployer domain add <domain>");

  const guess = guessBuild();
  let zone, fqdn, buildCmd = guess.cmd, outDir = guess.dir;

  if (directTarget && directTarget.includes(".")) {
    fqdn = directTarget.trim().toLowerCase();
    zone = zones.find((z) => fqdn === z.name || fqdn.endsWith("." + z.name));
    if (!zone) throw new Error(`Domain Cloudflare'de yok: ${fqdn}`);
  } else {
    const rl = createInterface({ input, output });
    try {
      const last = readState().lastDomain;
      const defIdx = Math.max(0, zones.findIndex((z) => z.name === last));

      const repoLabel = git ? `${git.owner}/${git.repo}` : path.basename(process.cwd());
      const branchLabel = git ? `(${git.branch})` : "(worker)";
      console.log(`\n  ${c.b(repoLabel)} ${c.d(branchLabel)}\n`);
      console.log(`  ${c.b("Hangi domainde yayınlansın?")}`);
      zones.forEach((z, i) => {
        const st = z.status === "active" ? c.g("●") : c.y("○");
        console.log(`    ${c.c(i + 1)}) ${st} ${z.name}`);
      });
      console.log("");
      const dAns = (await rl.question(`  Seçim [${defIdx + 1}]: `)).trim();
      zone = zones[Math.max(0, (parseInt(dAns, 10) || defIdx + 1) - 1)] || zones[defIdx];

      const defSub = (git ? git.repo : path.basename(process.cwd())).toLowerCase().replace(/[^a-z0-9-]/g, "-");
      console.log(`\n  ${c.b("Adres adı ne olsun?")}`);
      console.log(c.d(`  Enter = ${defSub}.${zone.name}`));
      console.log(c.d(`  "-"   = direkt ${zone.name}\n`));
      const subAns = (await rl.question(`  Ad [${defSub}]: `)).trim().toLowerCase();
      fqdn = subAns === "-" ? zone.name : `${subAns || defSub}.${zone.name}`;

      if (customFlag) {
        console.log("");
        buildCmd = (await rl.question(`  Build komutu [${guess.cmd || "yok"}]: `)).trim() || guess.cmd;
        outDir = (await rl.question(`  Çıktı klasörü [${guess.dir}]: `)).trim() || guess.dir;
      }
    } finally {
      rl.close();
    }
  }

  writeState({ lastDomain: zone.name });

  if (wranglerCfg) {
    console.log(`\n  ${c.c("→")} ${c.b("https://" + fqdn)} ${c.d("(Cloudflare Worker)")}\n`);
    await deployWorker(wranglerCfg, fqdn);
    return;
  }

  console.log(`\n  ${c.c("→")} ${c.b("https://" + fqdn)} ${c.d(`(${buildCmd || "statik"} → ${outDir})`)}\n`);

  const projectName = fqdn.replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").slice(0, 58);

  const project = await spin("Proje hazırlanıyor", async () => {
    try {
      const existing = await cf(`/accounts/${accId}/pages/projects/${projectName}`);
      if (customFlag) {
        return await cf(`/accounts/${accId}/pages/projects/${projectName}`, {
          method: "PATCH",
          body: JSON.stringify({ build_config: { build_command: buildCmd, destination_dir: outDir } }),
        });
      }
      return existing;
    } catch {
      return await cf(`/accounts/${accId}/pages/projects`, {
        method: "POST",
        body: JSON.stringify({
          name: projectName,
          production_branch: git.branch,
          build_config: { build_command: buildCmd, destination_dir: outDir },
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
    }
  });

  const target = project.subdomain || `${projectName}.pages.dev`;

  await spin(`Domain: ${fqdn}`, async () => {
    try {
      await cf(`/accounts/${accId}/pages/projects/${projectName}/domains`, {
        method: "POST",
        body: JSON.stringify({ name: fqdn }),
      });
    } catch (e) {
      if (!e.message.includes("already")) throw e;
    }
    await ensureDnsCname(zone.id, fqdn, target);
  });

  await spin("Deploy başlatılıyor", async () => {
    try {
      await cf(`/accounts/${accId}/pages/projects/${projectName}/deployments`, { method: "POST" });
    } catch {}
  });

  console.log(`\n${c.g("✓ Yayında:")} ${c.b("https://" + fqdn)}`);
  console.log(c.d(`  Her git push otomatik günceller.\n`));
}

async function cmdLogs(name) {
  const { accId } = getCreds();
  if (!name) return console.error("Kullanım: deployer logs <proje-adı>");
  const deps = await spin("Son deploy alınıyor", () =>
    cf(`/accounts/${accId}/pages/projects/${name}/deployments`)
  );
  const last = deps[0];
  if (!last) return console.log(c.d("Henüz deploy yok."));
  const st = last.latest_stage?.status;
  const col = st === "success" ? c.g(st) : st === "failure" ? c.r(st) : c.y(st || "bekliyor");
  console.log(`\n  Durum: ${col} ${c.d("(" + (last.latest_stage?.name || "-") + ")")}\n`);
  const logs = await cf(`/accounts/${accId}/pages/projects/${name}/deployments/${last.id}/history/logs`);
  for (const row of (logs.data || []).slice(-15)) console.log("  " + row.line);
  console.log("");
}

function help() {
  console.log(`
${c.b("deployer")} ${c.d("— tek komutla yayına al")}

  ${c.c("deployer")}                    İnteraktif yayınla
  ${c.c("deployer")} <app.domain.com>   Sorusuz tek komut yayınla
  ${c.c("deployer")} --custom           Build ayarlarını sor/güncelle
  ${c.c("deployer list")}               Yayındaki projeler
  ${c.c("deployer logs")} <proje>       Son deploy durumu ve hata logu
  ${c.c("deployer domain list")}        Ana domainler
  ${c.c("deployer domain add")} <dom>   Domain ekle
  ${c.c("deployer domain remove")} <d>  Domain sil
  ${c.c("deployer login")}              Cloudflare girişi
`);
}

const args = process.argv.slice(2);
const customFlag = args.includes("--custom");
const pos = args.filter((a) => !a.startsWith("--"));
const [cmd, sub, arg] = pos;

(async () => {
  try {
    if (!cmd) await cmdDeploy(null, customFlag);
    else if (cmd === "help" || cmd === "-h") help();
    else if (cmd === "login") await cmdLogin();
    else if (cmd === "list") await cmdList();
    else if (cmd === "logs") await cmdLogs(sub);
    else if (cmd === "domain" && sub === "list") await cmdDomainList();
    else if (cmd === "domain" && sub === "add") await cmdDomainAdd(arg);
    else if (cmd === "domain" && sub === "remove") await cmdDomainRemove(arg);
    else if (cmd.includes(".")) await cmdDeploy(cmd, customFlag);
    else help();
  } catch (e) {
    console.error(c.r("✗ " + e.message));
    process.exit(1);
  }
})();
