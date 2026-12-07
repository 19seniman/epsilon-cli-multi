# epsilon-cli-multi — Epsilon Miner multi-akun (mining.epsilons.io)

# Register account:  https://t.me/Epsiloncrypto_bot/Epsilon?startapp=EPS-C9392EB9

```
┌──────────────────────────────────────────────┐
│  E P S I L O N   multi-account               │
│  project  Epsilon Miner · mining.epsilons.io │
│  author   19Seniman                          │
│  build    v2.0.0                             │
└──────────────────────────────────────────────┘
```

## 1) Clone & siapkan akun

```bash
git clone https://github.com/19seniman/epsilon-cli-multi.git
cd epsilon-cli-multi
cp accounts.example.json accounts.json
```

Isi `accounts.json` — satu objek per akun. `initData` diambil dari Telegram Web:
buka mini app → **F12** → *Network* → request `/auth/telegram` → *Payload* → copy `initData`.

```json
{
  "accounts": [
    { "name": "utama", "initData": "query_id=...&hash=..." },
    { "name": "kedua", "initData": "query_id=...&hash=...", "proxy": "http://user:pass@127.0.0.1:8080" }
  ]
}
```

`name` dipakai sebagai nama file, jadi hanya huruf/angka/titik/dash. `proxy` opsional.

## 2) Login semua akun

```bash
node epsilon-multi.js login
```

Token disimpan di `state/<nama>.json` (mode 600) — terpisah per akun, tidak pernah saling menimpa.

## 3) Cek saldo & status

```bash
node epsilon-multi.js status
node epsilon-multi.js list
```

## 4) Mulai & klaim mining

```bash
node epsilon-multi.js auto --tasks
```

## Mengapa terpisah per akun

- **Sesi terisolasi** — token, header, dan state tidak dibagi, jadi akun A tidak bisa merusak sesi B.
- **Stagger** — akun tidak menembak server di detik yang sama; mengurangi 429 dan pola yang terlalu rapi.
- **Proxy per akun** — opsional. Butuh paket `undici`: `npm i undici`. Tanpa itu, proxy dilewati dengan peringatan.
- **Log per akun** — `logs/<nama>.log`, jadi kegagalan satu akun mudah dilacak.

## Catatan

- `accounts.json`, `state/`, dan `logs/` masuk `.gitignore` — jangan pernah commit initData atau token.
- `initData` adalah kredensial sesi Telegram: perlakukan seperti password.
- IP publik tetap sama kalau semua akun jalan dari satu jaringan; proxy hanya mengubah lapisan itu, bukan
  fingerprint TLS, header, atau pola waktu. Pakai multi-akun sesuai aturan platform yang bersangkutan.
- MIT License.
