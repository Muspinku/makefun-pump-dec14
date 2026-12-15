# Pump.fun 6H Paper Sprint (Dec 14) — Right-Tail Flow Rider

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Muspinku/makefun-pump-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Muspinku/makefun-pump-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Bot paper trading deterministik untuk replay 6 jam pump.fun dengan modal
10 SOL, dinilai dari Net PnL. Strateginya berburu ekor kanan dengan
selektivitas tinggi: masuk hanya saat arus beli terbukti ramai dan
tersebar, ambil untung di +30% atau biarkan trailing stop mengunci
kenaikan, dan potong posisi yang macet dengan cepat.

## Strategi

**Entry** — semua syarat wajib terpenuhi bersamaan:

- Umur kurva 300–90.000 slot, cadangan riil 5–60 SOL.
- Jendela arus 600 slot terakhir: net flow ≥ 0,3 SOL, minimal 9 transaksi
  beli dari minimal 10 pembeli unik, porsi volume beli ≥ 65%, pembeli
  terbesar ≤ 75% total beli, dan tidak ada satu penjualan pun yang
  melebihi 10% cadangan riil.
- Kenaikan harga dalam jendela 0–35% dan harga sekarang masih ≥ 90% dari
  harga tertinggi jendela (momentum belum patah, belum terlalu jauh lari).
- Creator tidak menjual dalam 900 slot terakhir.
- Maksimal satu kali entry per mint selama run, entry baru berhenti
  setelah 18.000 detik berjalan, maksimal 2 entry baru per batch
  diurutkan dari net flow terbesar.

**Ukuran posisi** — hingga 1,0 SOL per posisi (dibatasi cap 1% cadangan
riil dan kas bebas), add-on hingga total 3 tranche hanya bila posisi
tidak sedang rugi lebih dari 2% dan arus jendela tidak negatif.

**Exit** — jual seluruh posisi bila salah satu terpenuhi:

- Take profit di +30% dari biaya.
- Trailing stop: setelah nilai puncak mencapai +8% dari biaya, jual bila
  nilai turun 9% dari puncak.
- Stop loss −20%.
- Batas waktu pegang 200 slot bila belum mencapai +8%, plus aturan stall
  di 220 slot bila kenaikan di bawah 1,5%.
- Order jual yang gagal/ditolak (mis. failed tx) dicoba lagi di batch
  berikutnya — posisi tidak pernah terkunci oleh satu order gagal.

**Probe guardrail** — target 24 mint round trip. Bila laju round trip
tertinggal dari pace waktu (atau setelah 16.200 detik), bot membeli probe
0,012 SOL di kurva aktif paling likuid yang belum pernah round trip, lalu
menjualnya pada batch berikutnya setelah fill beli terlihat. Mint probe
tidak akan dimasuki strategi sesudahnya.

Bot sepenuhnya deterministik: tanpa `Date.now`, `Math.random`, atau IO,
dan urutan iterasi selalu terurut sehingga replay yang sama menghasilkan
order yang sama.

## Hasil backtest

Diuji dengan simulator lokal (latency 2 slot, fee kurva 1,25% per sisi,
tx fee, failed tx 2%) pada dataset dev kit: 4 jendela 6 jam disjoint
menghasilkan PnL [+0,468, −0,014, +0,282, +0,229] SOL — positif 3 dari
4, total **+0,97 SOL**, drawdown maksimum **1,7%**, round trip 24–26 mint
per jendela. Tujuh jendela 6 jam bergeser (offset 3 jam) total +1,34 SOL,
positif 4 dari 7. Angka ini hasil backtest atas data historis dengan
model fill aproksimasi — bukan jaminan hasil pada data penilaian final,
yang bisa berbeda jauh dari jendela dev mana pun.

## Menjalankan

```bash
node main.ts
```

`main.ts` menyambungkan `makeBot()` dari `strategy.ts` ke shim protokol
di `vendor/makefun-bot.ts` dan menjalankannya.

## Lisensi

MIT
