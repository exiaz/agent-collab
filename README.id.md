# agent-collab

**Satu setup untuk Claude Code, OpenAI Codex, dan Google Antigravity yang bekerja di laptop dan repo yang sama.**

[English](README.md)

Kalau Anda memakai beberapa coding agent sekaligus, mereka tidak saling tahu. Satu agent bisa membuang kerja agent lain yang belum di-commit lewat `git checkout -- .`, dua agent bisa mengedit file yang sama bersamaan, dan saat kuota satu agent habis, agent berikutnya mulai tanpa tahu apa yang sudah dikerjakan. Setiap agent juga cenderung memakai model termahal untuk pekerjaan yang bisa dikerjakan model murah.

`agent-collab` menambahkan satu lapisan bersama di bawah ketiga agent:

- **Guard koordinasi** yang berjalan sebagai hook di setiap agent: meng-claim file, melindungi kerja agent lain yang belum di-commit, dan mengatur izin delegasi.
- **Desain role** yang memberi setiap agent tim yang sama: orchestrator, main worker, light worker, dan collaborator dari provider lain untuk second opinion.
- **Handoff** yang memindahkan pekerjaan yang belum selesai ke agent berikutnya saat kuota habis.
- **Pesan kuota** yang memberi tahu agent kapan memindahkan pekerjaan di 70%, 90%, dan 95%.
- **Instruksi dan skill bersama** supaya ketiga agent mengikuti aturan yang sama.

## Tujuan

1. **Harmonis.** Agent tidak pernah menimpa atau membuang kerja agent lain. Setiap perubahan punya satu pemilik.
2. **Efisien.** Pekerjaan dikerjakan model termurah yang mampu. Model mahal untuk merencanakan dan mereview.
3. **Kuota seimbang.** Pekerjaan pindah ke provider dengan sisa kuota terbanyak sebelum ada yang habis.
4. **Portabel.** Satu installer untuk menyiapkan PC baru, tetap jalan walau hanya satu atau dua agent yang terpasang.

## Role

| Role | Claude | Codex | Antigravity |
|---|---|---|---|
| Orchestrator: plan, brief, baca diff, test, commit | Opus · Medium | `gpt-6.3-astra` · Medium | `gemini-4-neon-medium` |
| Collaborator: second opinion read-only, provider lain | Opus · Medium | `gpt-6.3-astra` · Medium | `gemini-4-neon-medium` |
| Main worker: implementasi, debugging, test | Sonnet · Medium | `gpt-6.2-sol` · Medium | `gemini-4-hydrogen-medium` |
| Light worker: scan, cari, edit kecil, commit | Haiku · Low | `gpt-6.1-terra` · Low | `gemini-4-hydrogen-low` |

Kalau Opus hampir habis, role orchestrator pindah dengan urutan: Claude Opus, lalu Codex Astra, lalu Antigravity Neon. Aturan lengkap ada di [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md). Buka [docs/role-map.html](docs/role-map.html) di browser untuk peta interaktif (Indonesia dan Inggris).

Nama model bisa berubah. Sesuaikan tabel di `docs/AGENT_WORKFLOW.md` dan file di `templates/agents/` dengan model yang tersedia di akun Anda.

## Yang dilakukan guard

| Situasi | Hasil |
|---|---|
| Agent B mengedit, men-stage, atau membuang file yang diubah agent A dan belum di-commit | Ditolak (`DIRTY_FILE_OWNED`) sampai A commit, A melakukan handoff, atau Anda bilang "ambil alih" |
| Dua agent menulis file yang sama atau menjalankan write command di worktree yang sama | Yang kedua menunggu (`SCOPE_CONFLICT`) |
| Agent menjalankan subagent atau CLI agent lain tanpa izin Anda | Ditolak (`EXPLICIT_DELEGATION_REQUIRED`) |
| Worker mencoba push, reset, atau mendelegasikan lagi | Ditolak |
| Orchestrator mencoba menghapus worktree yang dirty atau belum di-merge, atau checkout aktif | Ditolak (`UNSAFE_WORKTREE`). Worker selalu ditolak. |
| Sesi dimulai saat sesi lain bekerja di worktree berbeda dari repository yang sama | Agent mendapat daftar file mereka yang belum di-commit |
| Kuota di 70 / 90 / 95% | Agent mendapat pesan `[agent-collab:quota]` |

Commit: orchestrator meng-commit perubahannya sendiri yang sudah diverifikasi secara lokal tanpa bertanya (file di-stage per path, check lulus, tidak ada file yang sudah dirty sebelum ia mulai) dan hanya melaporkan hash-nya. Push selalu butuh permintaan Anda. Detail: [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md), "Commit rules".

Delegasi mati secara default. Delegasi aktif untuk satu turn kalau prompt Anda memintanya ("delegasikan", "gunakan haiku sebagai scanner", "pakai sol", "use codex as reviewer", "deploy agent paralel"), atau untuk satu project kalau `AGENTS.md` project itu berisi baris `Standing delegation: enabled`. Teks skill atau command bukan permintaan: agent mengerjakan langkahnya sendiri, dan bertanya dulu kalau pekerjaannya butuh agent paralel. Detail: [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Kerja paralel

Beri setiap writer satu branch dan satu worktree sendiri. `git worktree add` tetap bisa dijalankan saat agent lain memegang checkout utama, dan worktree yang dibuat Claude di `.claude/worktrees` dihitung sebagai checkout terpisah. Setiap file punya satu owner, dan satu integrator me-merge branch satu per satu lalu menjalankan test setelah setiap merge. Detail: [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md), "Parallel work".

## Instalasi

Butuh Node.js 20 atau lebih baru, Git, dan minimal satu dari Claude Code, Codex, atau Antigravity. Membaca history Codex atau Antigravity lewat skill `shared-conversation-history` butuh Node.js 22.13 atau lebih baru, dan 22.15 atau lebih baru untuk session lama yang dikompres Codex.

```sh
git clone https://github.com/exiaz/agent-collab.git
cd agent-collab
node install/install.mjs            # dry run: hanya menampilkan rencana
node install/install.mjs --apply    # pasang
node install/install.mjs --apply --skills       # sekalian pasang skill bawaan
node install/install.mjs --apply --set-models   # sekalian set Claude ke Opus 5.6 effort medium (pakai Claude Code 2.1.354 atau lebih baru)
node install/install.mjs --apply --keep-docs    # update, tapi pertahankan AGENT_WORKFLOW.md dan PROTOCOL.md milik Anda
```

Installer akan:

- Mendeteksi agent yang terpasang dan melewati yang tidak ada. Jalankan lagi setelah Anda memasang agent lain.
- Menyalin runtime ke `~/.agent-collab`.
- Menambahkan blok bertanda ke `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, dan `~/.gemini/config/AGENTS.md`. Teks di luar blok tidak diubah.
- Menambahkan hook guard ke `~/.claude/settings.json`, `~/.codex/hooks.json`, dan `~/.gemini/config/hooks.json`. Hook Anda yang lain tetap ada.
- Menambahkan agent native `Explore` dan `worker` (Claude) serta `scout` dan `worker` (Codex).
- Mem-backup setiap file sebelum diubah ke `~/.agent-collab/backups/install-<waktu>/`.
- Aman dijalankan berulang; run kedua tidak mengubah apa pun.

Setelah instalasi:

1. **Codex:** buka Codex lalu setujui hook baru lewat `/hooks`. Codex tidak menjalankan hook yang berubah sebelum Anda trust. Update hanya memintanya lagi kalau hook Codex berubah.
2. Restart agent.
3. Cek runtime: `node ~/.agent-collab/runtime/coord.test.mjs`.

## Skill

| Skill | Fungsi | Sumber | Cara pasang |
|---|---|---|---|
| karpathy-guidelines | Perubahan kode yang sederhana dan fokus | [multica-ai/andrej-karpathy-skills](https://github.com/multica-ai/andrej-karpathy-skills), MIT | Bawaan (`--skills`) |
| asd-ste100 | Bahasa Inggris teknis yang jelas untuk brief dan pesan error | [danyuchn/asd-ste100-skill](https://github.com/danyuchn/asd-ste100-skill), MIT | Bawaan |
| awesome-design-md | Referensi desain untuk UI bergaya brand | [VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md), MIT | Bawaan |
| shared-conversation-history | Mencari dan membaca chat Claude, Codex, dan Antigravity sebelumnya saat melanjutkan kerja | repo ini | Bawaan |
| caveman | Jawaban singkat, intinya dulu | [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman), Apache-2.0 | `npx skills add JuliusBrussee/caveman -g` |
| ponytail | Perubahan terkecil yang lengkap; tidak over-engineering | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), MIT | `claude plugin marketplace add DietrichGebert/ponytail && claude plugin install ponytail@ponytail` |
| codebase-memory | Eksplorasi struktur kode lewat graph, hemat token | [DeusData/codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) | Lihat README-nya |

Skill bawaan dipasang ke `~/.agents/skills` (dibaca Codex) dan di-link ke `~/.claude/skills` serta `~/.gemini/config/skills`.

## Handoff saat kuota habis

1. Agent menulis `~/.agent-collab/state/handoff/<project>.md`: apa yang berubah, sisa langkah, yang gagal, dan keputusan.
2. Agent menyerahkan file yang belum di-commit ke agent berikutnya:
   ```sh
   node ~/.agent-collab/runtime/coord.mjs handoff <workspace> --to codex --agent claude --session <session id>
   ```
3. Anda membuka agent berikutnya. Pesan pertamanya menyebut file yang diserahkan dan lokasi catatannya.

## Bagian opsional

- **Angka kuota** Codex dan Antigravity diambil dari `acm-cli usage` (AI Config Manager). Tanpa itu, angkanya "unknown" dan tidak ada pesan kuota untuk kedua provider itu. Angka Claude diambil dari tool usage Claude desktop.
- **Vault catatan bersama:** folder yang diedit bergantian oleh semua agent (misalnya vault Obsidian) bisa dibebaskan dari dirty file ownership lewat file `.agent-collab-no-dirty-owner`. Hanya Anda yang bisa membuatnya.
- **Guard lokal project:** sebuah project bisa membawa guard sendiri di `.agents/hooks/collab-guard.mjs`, dan guard global lalu menyerahkan file locking ke guard itu.

## Kalau ada masalah

| Yang muncul | Yang perlu dilakukan |
|---|---|
| `SCOPE_CONFLICT` | Agent lain sedang menulis di worktree yang sama. Tunggu, atau pakai worktree terpisah. Kalau pesannya menyebut folder induk project Anda, lakukan update: sebelum 1.6.9, `cd` kedua dalam satu command bisa mengklaim folder yang salah. |
| `EXPLICIT_DELEGATION_REQUIRED` padahal Anda sudah meminta | Kirim ulang sebagai perintah langsung yang menyebut tujuannya, dengan alasan di belakang: "gunakan codex untuk review karena kuota saya sudah di 30%". Nama produk saja ("gunakan codex"), pertanyaan, syarat, atau cerita kejadian yang sudah lewat tidak dihitung. |
| `EXPLICIT_DELEGATION_REQUIRED` untuk command yang tidak menjalankan agent | Lakukan update: sebelum 1.6.9, string PowerShell yang berakhir dengan nama agent (`$dir='C:\work\Codex'`) dianggap menjalankan agent. |
| `DIRTY_FILE_OWNED` | Minta owner-nya commit atau handoff, atau tulis "ambil alih" di prompt Anda. |
| Codex berjalan tanpa guard setelah update | Setujui hook yang berubah lewat `/hooks`. |
| Worker Antigravity selesai dengan laporan kosong | Update ke 1.6.6 atau lebih baru. Worker headless tidak bisa menjawab permintaan izin, jadi brief-nya sekarang melarang tool MCP, dan pesan error-nya menyebut tool yang ditolak. |

Cara update: `git pull`, lalu `node install/install.mjs` untuk melihat rencananya, lalu command yang sama dengan `--apply` dan opsi yang Anda pakai (`--skills`, `--keep-docs`).

## Uninstall

Hapus entri hook yang berisi `agent-collab/runtime/guard.mjs` dari ketiga file hook, hapus blok bertanda `<!-- agent-collab ... -->` dan blok terkait dari ketiga file instruksi, lalu hapus `~/.agent-collab`. Backup dari instalasi menyimpan versi lama setiap file.

## Test

```sh
npm test                            # semua test di bawah, sekitar 3 sampai 5 menit
node --test test/install.test.mjs   # installer
node --test test/history.test.mjs   # history reader
node runtime/coord.test.mjs         # guard dan runtime koordinasi
```

GitHub Actions menjalankan test di Windows dan Ubuntu, dan memindai setiap push untuk path pribadi dan secret.

## Lisensi

MIT, lihat [LICENSE](LICENSE). Skill pihak ketiga yang dibundel tetap memakai lisensinya masing-masing, lihat [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
