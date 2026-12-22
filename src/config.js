'use strict';
const path = require('path');
const { SPOT, FUT } = require('./exchanges');
const { DEFAULT_BASIS } = require('./basis');
const { DEFAULT_COMBO } = require('./combo');

const fees = {}; for (const [k, v] of Object.entries(SPOT)) fees[k] = v.fee;
const futFees = {}; for (const [k, v] of Object.entries(FUT)) futFees[k] = v.fee;
const exchanges = {}; for (const k of Object.keys(SPOT)) exchanges[k] = true;

const DEFAULT_SETTINGS = {
  capital: 100,          // USDT engagés par trade (sert au calcul du gain net réel)
  minVolume: 50000,      // volume 24 h minimum (USDT) sur chaque exchange
  maxSpreadPct: 1,       // spread achat/vente maximum sur un exchange
  minGrossPct: 0.4,      // écart brut minimum pour être affiché
  minNetPct: 0.15,       // gain net minimum (après frais et glissement) pour « EXÉCUTABLE »
  suspectGrossPct: 3,    // au-delà : écart jugé suspect
  collisionPct: 15,      // au-delà : possible collision de symboles
  persistMin: 30,        // minutes avant de juger un écart « persistant »
  scanSec: 15,
  verifyTop: 15,         // nombre d'opportunités vérifiées par carnet d'ordres à chaque scan
  exchanges,
  fees,                  // frais taker (%) par exchange : à ajuster selon ton niveau de frais
  futFees,
  blacklist: [],
  alerts: { on: false, minNetPct: 0.5, cooldownMin: 30 },
  futures: { minVol: 1000000 },
  spot: { tf: '4h', count: 24 },
  basis: DEFAULT_BASIS,
  combo: DEFAULT_COMBO,
};

const config = {
  port: Number(process.env.PORT) || 3000,
  dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data'),
  adminKey: process.env.ARBI_KEY || '',
  telegram: { token: process.env.TELEGRAM_BOT_TOKEN || '', chatId: process.env.TELEGRAM_CHAT_ID || '' },
  upstash: { url: process.env.UPSTASH_REDIS_REST_URL || '', token: process.env.UPSTASH_REDIS_REST_TOKEN || '' },
  publicUrl: process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '',
  keepaliveMin: Number(process.env.KEEPALIVE_MIN) || 14,
};

module.exports = { config, DEFAULT_SETTINGS };
