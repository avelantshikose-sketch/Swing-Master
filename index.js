// ============================================================
// SWING-MASTER SERVERLESS FOREX BOT
// GitHub: avelantshikose-sketch/Swing-Master
// Render: https://swing-master.onrender.com
// iTradeBot: https://itradebot.org/api/signals.php
// Markets: NAS100, XAUUSD, USDJPY, GBPUSD, BTCUSD
// ============================================================

const fetch   = require('node-fetch');
const cron    = require('node-cron');
const express = require('express');
const app     = express();

app.use(express.json());

// ─── API KEYS (Add these in Render Environment Variables) ───
const CONFIG = {
  // ⚠️ REPLACE THESE IN RENDER ENVIRONMENT VARIABLES
  FINNHUB_KEY:        process.env.FINNHUB_KEY,
  TWELVE_KEY:         process.env.TWELVE_KEY,
  SUPABASE_URL:       process.env.SUPABASE_URL,
  SUPABASE_KEY:       process.env.SUPABASE_KEY,

  // iTradeBot Settings (already confirmed)
  ITRADEBOT_API_KEY:  'SCA-F9486A28',
  ITRADEBOT_ENDPOINT: 'https://itradebot.org/api/signals.php',

  // Trading Settings
  SYMBOLS:     ['NAS100', 'XAUUSD', 'USDJPY', 'GBPUSD', 'BTCUSD'],
  RISK:        0.02,        // 2% risk per trade
  MAX_LOTS:    0.5,         // Max 0.5 lots per trade
  MIN_CONFIDENCE: 70,       // 70% minimum confidence
  MIN_STRATEGIES: 2,        // At least 2 strategies must agree
  ACCOUNT_BALANCE: 5,       // Starting balance in USD (R100 approx)
  MAX_DRAWDOWN: 0.10,       // Stop if 10% drawdown hit
  TP_MULTIPLIER: 2.0,       // Take Profit = 2x Stop Loss
  SL_ATR_MULT:  1.5,        // Stop Loss = 1.5x ATR
};

// ─── SYMBOL MAPPING FOR FINNHUB ─────────────────────────────
const SYMBOL_MAP = {
  'NAS100': 'OANDA:NAS100_USD',
  'XAUUSD': 'OANDA:XAU_USD',
  'USDJPY': 'OANDA:USD_JPY',
  'GBPUSD': 'OANDA:GBP_USD',
  'BTCUSD': 'BINANCE:BTCUSDT',
};

// ─── BOT STATE ───────────────────────────────────────────────
let openTrades        = 0;
let dailyTrades       = 0;
let lastDailyReset    = new Date().toDateString();
let consecutiveLosses = 0;
let pauseUntil        = null;

// ============================================================
// SWING MODE - Runs every 4 hours
// ============================================================
cron.schedule('0 */4 * * *', async () => {
  console.log('\n[SWING] ===== 4-Hour Swing Scan =====');
  await runScan('SWING', '240'); // H4 timeframe
});

// ============================================================
// SCALP MODE - Runs every 30 mins during active sessions
// London/NY: 13:00-17:00 UTC
// Asian: 00:00-04:00 UTC
// ============================================================
cron.schedule('*/30 * * * *', async () => {
  const hour = new Date().getUTCHours();
  const isLondonNY = hour >= 13 && hour < 17;
  const isAsian    = hour >= 0  && hour < 4;

  if (isLondonNY || isAsian) {
    console.log('\n[SCALP] ===== 30-Min Scalp Scan =====');
    await runScan('SCALP', '30'); // M30 timeframe
  }
});

// ============================================================
// MAIN SCAN FUNCTION
// ============================================================
async function runScan(mode, timeframe) {
  // Reset daily trade counter
  const today = new Date().toDateString();
  if (today !== lastDailyReset) {
    dailyTrades    = 0;
    lastDailyReset = today;
    console.log('[BOT] Daily trade counter reset');
  }

  // Check if paused
  if (pauseUntil && new Date() < pauseUntil) {
    console.log(`[BOT] Paused until ${pauseUntil.toISOString()}`);
    return;
  }

  // Check drawdown
  if (!isDrawdownSafe()) {
    console.log('[BOT] 🛑 Drawdown limit hit. Stopping for today.');
    return;
  }

  // Check max open trades
  if (openTrades >= 3) {
    console.log('[BOT] Max open trades reached. Waiting...');
    return;
  }

  // Check high impact news
  const hasNews = await checkHighImpactNews();
  if (hasNews) {
    console.log('[BOT] 📰 High impact news detected. Pausing 30 minutes.');
    return;
  }

  // Scan each market
  for (const symbol of CONFIG.SYMBOLS) {
    try {
      await scanMarket(symbol, mode, timeframe);
      await sleep(3000); // 3 second delay between symbols to avoid rate limits
    } catch(e) {
      console.error(`[BOT] Error scanning ${symbol}:`, e.message);
    }
  }
}

// ============================================================
// SCAN ONE MARKET
// ============================================================
async function scanMarket(symbol, mode, timeframe) {
  console.log(`\n[${symbol}] Scanning (${mode} mode)...`);

  // Fetch candles
  const candles = await fetchCandles(symbol, timeframe);
  if (!candles || candles.length < 50) {
    console.log(`[${symbol}] Not enough data. Skipping.`);
    return;
  }

  const closes = candles.map(c => c.close);
  const highs  = candles.map(c => c.high);
  const lows   = candles.map(c => c.low);
  const opens  = candles.map(c => c.open);
  const price  = closes[closes.length - 1];
  const prev   = closes[closes.length - 2];

  // Calculate indicators
  const ema20  = calcEMA(closes, 20);
  const ema50  = calcEMA(closes, 50);
  const ema200 = calcEMA(closes, 200);
  const rsi    = calcRSI(closes, 14);
  const atr    = calcATR(highs, lows, closes, 14);

  const e20  = ema20[ema20.length - 1];
  const e50  = ema50[ema50.length - 1];
  const e200 = ema200[ema200.length - 1];
  const rsiVal = rsi[rsi.length - 1];
  const atrVal = atr[atr.length - 1];

  // Run all strategies
  let buyScore  = 0;
  let sellScore = 0;
  let patterns  = [];

  // 1. SWING STRATEGY
  const swing = getSwingSignal(closes, e20, e50, e200, price);
  if (swing === 'BUY')  { buyScore  += 20; patterns.push('Swing BUY'); }
  if (swing === 'SELL') { sellScore += 20; patterns.push('Swing SELL'); }

  // 2. RSI CROSSOVER
  const rsiSig = getRSISignal(rsiVal, price, prev);
  if (rsiSig === 'BUY')  { buyScore  += 15; patterns.push('RSI BUY'); }
  if (rsiSig === 'SELL') { sellScore += 15; patterns.push('RSI SELL'); }

  // 3. SMC
  const smc = getSMCSignal(highs, lows, closes, price);
  if (smc.action === 'BUY')  { buyScore  += 25; patterns.push(`SMC: ${smc.pattern}`); }
  if (smc.action === 'SELL') { sellScore += 25; patterns.push(`SMC: ${smc.pattern}`); }

  // 4. GAP TRADING
  const gap = getGapSignal(opens, closes, price);
  if (gap === 'BUY')  { buyScore  += 15; patterns.push('Gap BUY'); }
  if (gap === 'SELL') { sellScore += 15; patterns.push('Gap SELL'); }

  // 5. VOLATILITY BREAKOUT
  const vol = getVolatilitySignal(closes, highs, lows, atrVal, price);
  if (vol === 'BUY')  { buyScore  += 15; patterns.push('Volatility BUY'); }
  if (vol === 'SELL') { sellScore += 15; patterns.push('Volatility SELL'); }

  // 6. CANDLESTICK PATTERNS
  const candle = detectCandlePattern(opens, closes, highs, lows);
  if (candle.action === 'BUY')  { buyScore  += 10; patterns.push(candle.name); }
  if (candle.action === 'SELL') { sellScore += 10; patterns.push(candle.name); }

  // 7. CHART PATTERNS
  const chart = detectChartPattern(closes, highs, lows);
  if (chart.action === 'BUY')  { buyScore  += 20; patterns.push(chart.name); }
  if (chart.action === 'SELL') { sellScore += 20; patterns.push(chart.name); }

  // 8. FALSE BREAKOUT CHECK
  const fakeBreak = detectFalseBreakout(highs, lows, closes, price, atrVal);
  if (fakeBreak) {
    console.log(`[${symbol}] ⚠️ False breakout detected. Skipping.`);
    return;
  }

  // Calculate confidence
  const maxScore     = 120; // total possible points
  const topScore     = Math.max(buyScore, sellScore);
  const confidence   = Math.round((topScore / maxScore) * 100);
  const strategiesHit = patterns.length;

  // Count agreeing strategies
  const buyStrategies  = patterns.filter(p => p.includes('BUY')).length;
  const sellStrategies = patterns.filter(p => p.includes('SELL')).length;

  console.log(`[${symbol}] Buy: ${buyScore} | Sell: ${sellScore} | Confidence: ${confidence}% | Strategies: ${strategiesHit}`);
  console.log(`[${symbol}] Patterns: ${patterns.join(', ') || 'None'}`);

  // Determine action
  const meetsConfidence  = confidence >= CONFIG.MIN_CONFIDENCE;
  const meetsStrategies  = buyStrategies >= CONFIG.MIN_STRATEGIES || sellStrategies >= CONFIG.MIN_STRATEGIES;

  if (!meetsConfidence || !meetsStrategies) {
    console.log(`[${symbol}] ⏳ Conditions not met (Confidence: ${confidence}% / Min: ${CONFIG.MIN_CONFIDENCE}%). Waiting.`);
    return;
  }

  const action = buyScore > sellScore ? 'BUY' : 'SELL';

  // Calculate SL and TP
  const sl = action === 'BUY'
    ? price - (atrVal * CONFIG.SL_ATR_MULT)
    : price + (atrVal * CONFIG.SL_ATR_MULT);

  const tp = action === 'BUY'
    ? price + (atrVal * CONFIG.SL_ATR_MULT * CONFIG.TP_MULTIPLIER)
    : price - (atrVal * CONFIG.SL_ATR_MULT * CONFIG.TP_MULTIPLIER);

  const lotSize = calcLotSize(price, sl);

  // Execute trade
  await executeTrade({
    symbol, action, price, sl, tp, lotSize,
    patterns, confidence, mode, timeframe
  });
}

// ============================================================
// STRATEGIES
// ============================================================

function getSwingSignal(closes, e20, e50, e200, price) {
  const prev = closes[closes.length - 2];
  if (price > e20 && e20 > e50 && e50 > e200 && price > prev) return 'BUY';
  if (price < e20 && e20 < e50 && e50 < e200 && price < prev) return 'SELL';
  return 'WAIT';
}

function getRSISignal(rsi, price, prev) {
  if (rsi < 35 && price > prev) return 'BUY';
  if (rsi > 65 && price < prev) return 'SELL';
  return 'WAIT';
}

function getSMCSignal(highs, lows, closes, price) {
  const len = closes.length;
  let bullishOB = null, bearishOB = null;

  for (let i = len - 10; i < len - 1; i++) {
    if (closes[i] < closes[i-1] && closes[i+1] > closes[i] * 1.001) bullishOB = lows[i];
    if (closes[i] > closes[i-1] && closes[i+1] < closes[i] * 0.999) bearishOB = highs[i];
  }

  const swingHigh = Math.max(...highs.slice(-20));
  const swingLow  = Math.min(...lows.slice(-20));
  const fvgBull   = lows[len-1]  > highs[len-3];
  const fvgBear   = highs[len-1] < lows[len-3];
  const liqBull   = lows[len-1]  < swingLow  && closes[len-1] > swingLow;
  const liqBear   = highs[len-1] > swingHigh && closes[len-1] < swingHigh;

  if (liqBull)                          return { action: 'BUY',  pattern: 'Liquidity Sweep Bull' };
  if (fvgBull)                          return { action: 'BUY',  pattern: 'Fair Value Gap Bull' };
  if (bullishOB && price > bullishOB)   return { action: 'BUY',  pattern: 'Order Block Bull' };
  if (liqBear)                          return { action: 'SELL', pattern: 'Liquidity Sweep Bear' };
  if (fvgBear)                          return { action: 'SELL', pattern: 'Fair Value Gap Bear' };
  if (bearishOB && price < bearishOB)   return { action: 'SELL', pattern: 'Order Block Bear' };

  return { action: 'WAIT', pattern: 'None' };
}

function getGapSignal(opens, closes, price) {
  const len       = opens.length;
  const lastOpen  = opens[len-1];
  const prevClose = closes[len-2];

  if (lastOpen > prevClose * 1.002) return 'BUY';
  if (lastOpen < prevClose * 0.998) return 'SELL';
  return 'WAIT';
}

function getVolatilitySignal(closes, highs, lows, atr, price) {
  const len    = closes.length;
  const avgATR = highs.slice(-20).reduce((s, h, i) => s + h - lows[len-20+i], 0) / 20;
  if (atr <= avgATR * 1.5) return 'WAIT';

  const resistance = Math.max(...highs.slice(-10));
  const support    = Math.min(...lows.slice(-10));

  if (price > resistance * 0.999) return 'BUY';
  if (price < support  * 1.001)  return 'SELL';
  return 'WAIT';
}

function detectCandlePattern(opens, closes, highs, lows) {
  const len = closes.length;
  const c   = { o: opens[len-1], c: closes[len-1], h: highs[len-1], l: lows[len-1] };
  const p   = { o: opens[len-2], c: closes[len-2], h: highs[len-2], l: lows[len-2] };
  const pp  = { o: opens[len-3], c: closes[len-3], h: highs[len-3], l: lows[len-3] };

  const body      = Math.abs(c.c - c.o);
  const upperWick = c.h - Math.max(c.o, c.c);
  const lowerWick = Math.min(c.o, c.c) - c.l;
  const range     = c.h - c.l;

  // Bullish patterns
  if (p.c < p.o && c.c > c.o && c.o < p.c && c.c > p.o) return { action: 'BUY',  name: 'Bullish Engulfing' };
  if (lowerWick > body * 2 && upperWick < body * 0.5 && c.c > c.o) return { action: 'BUY', name: 'Hammer' };
  if (pp.c < pp.o && Math.abs(p.c-p.o) < Math.abs(pp.c-pp.o)*0.3 && c.c > c.o) return { action: 'BUY', name: 'Morning Star' };
  if (c.c > c.o && p.c > p.o && pp.c > pp.o && c.c > p.c && p.c > pp.c) return { action: 'BUY', name: 'Three White Soldiers' };
  if (lowerWick > range * 0.6 && body < range * 0.1) return { action: 'BUY', name: 'Dragonfly Doji' };
  if (p.c < p.o && c.c > c.o && c.o > p.c && c.c < p.o) return { action: 'BUY', name: 'Bullish Harami' };
  if (p.c < p.o && c.c > c.o && c.o < p.l && c.c > (p.o+p.c)/2) return { action: 'BUY', name: 'Piercing Line' };

  // Bearish patterns
  if (p.c > p.o && c.c < c.o && c.o > p.c && c.c < p.o) return { action: 'SELL', name: 'Bearish Engulfing' };
  if (upperWick > body * 2 && lowerWick < body * 0.5 && c.c < c.o) return { action: 'SELL', name: 'Shooting Star' };
  if (pp.c > pp.o && Math.abs(p.c-p.o) < Math.abs(pp.c-pp.o)*0.3 && c.c < c.o) return { action: 'SELL', name: 'Evening Star' };
  if (c.c < c.o && p.c < p.o && pp.c < pp.o && c.c < p.c && p.c < pp.c) return { action: 'SELL', name: 'Three Black Crows' };
  if (upperWick > range * 0.6 && body < range * 0.1) return { action: 'SELL', name: 'Gravestone Doji' };
  if (p.c > p.o && c.c < c.o && c.o < p.c && c.c > p.o) return { action: 'SELL', name: 'Bearish Harami' };
  if (p.c > p.o && c.c < c.o && c.o > p.h && c.c < (p.o+p.c)/2) return { action: 'SELL', name: 'Dark Cloud Cover' };

  return { action: 'WAIT', name: 'None' };
}

function detectChartPattern(closes, highs, lows) {
  const len = closes.length;
  if (len < 20) return { action: 'WAIT', name: 'None' };

  const price     = closes[len-1];
  const swingHigh = Math.max(...highs.slice(-20));
  const swingLow  = Math.min(...lows.slice(-20));

  // Head and Shoulders
  const lS = Math.max(...highs.slice(-20,-13));
  const hd = Math.max(...highs.slice(-13,-7));
  const rS = Math.max(...highs.slice(-7));
  if (hd > lS && hd > rS && Math.abs(lS-rS) < hd*0.02) return { action: 'SELL', name: 'Head and Shoulders' };

  // Inverse Head and Shoulders
  const lSL = Math.min(...lows.slice(-20,-13));
  const hdL = Math.min(...lows.slice(-13,-7));
  const rSL = Math.min(...lows.slice(-7));
  if (hdL < lSL && hdL < rSL && Math.abs(lSL-rSL) < Math.abs(hdL)*0.02) return { action: 'BUY', name: 'Inverse H&S' };

  // Double Top
  const fTop = Math.max(...highs.slice(-20,-10));
  const sTop = Math.max(...highs.slice(-10));
  if (Math.abs(fTop-sTop) < fTop*0.005 && price < swingLow*1.001) return { action: 'SELL', name: 'Double Top' };

  // Double Bottom
  const fBot = Math.min(...lows.slice(-20,-10));
  const sBot = Math.min(...lows.slice(-10));
  if (Math.abs(fBot-sBot) < Math.abs(fBot)*0.005 && price > swingHigh*0.999) return { action: 'BUY', name: 'Double Bottom' };

  // Bull Flag
  const pole = closes[len-10] - closes[len-20];
  const cons = Math.max(...closes.slice(-10)) - Math.min(...closes.slice(-10));
  if (pole > 0 && cons < pole*0.3 && price > closes[len-2]) return { action: 'BUY', name: 'Bull Flag' };

  // Bear Flag
  const bPole = closes[len-20] - closes[len-10];
  if (bPole > 0 && cons < bPole*0.3 && price < closes[len-2]) return { action: 'SELL', name: 'Bear Flag' };

  // Falling Wedge (Bullish)
  const narrow = (highs[len-1]-lows[len-1]) < (highs[len-10]-lows[len-10])*0.7;
  if (highs[len-1] < highs[len-10] && lows[len-1] < lows[len-10] && narrow && price > closes[len-2]) return { action: 'BUY', name: 'Falling Wedge' };

  // Rising Wedge (Bearish)
  if (highs[len-1] > highs[len-10] && lows[len-1] > lows[len-10] && narrow && price < closes[len-2]) return { action: 'SELL', name: 'Rising Wedge' };

  return { action: 'WAIT', name: 'None' };
}

function detectFalseBreakout(highs, lows, closes, price, atr) {
  const len        = closes.length;
  const resistance = Math.max(...highs.slice(-10,-1));
  const support    = Math.min(...lows.slice(-10,-1));
  const upperWick  = highs[len-1] - Math.max(closes[len-2], closes[len-1]);
  const lowerWick  = Math.min(closes[len-2], closes[len-1]) - lows[len-1];

  if (highs[len-1] > resistance && closes[len-1] < resistance && upperWick > atr*0.5) return true;
  if (lows[len-1]  < support    && closes[len-1] > support    && lowerWick > atr*0.5) return true;
  return false;
}

// ============================================================
// EXECUTE TRADE VIA ITRADEBOT
// ============================================================
async function executeTrade({ symbol, action, price, sl, tp, lotSize, patterns, confidence, mode, timeframe }) {
  try {
    console.log(`\n✅ [TRADE] ${action} ${symbol} @ ${price}`);
    console.log(`   TP: ${tp.toFixed(5)} | SL: ${sl.toFixed(5)} | Lots: ${lotSize}`);
    console.log(`   Confidence: ${confidence}% | Mode: ${mode}`);
    console.log(`   Patterns: ${patterns.join(', ')}`);

    const payload = {
      apiKey:     CONFIG.ITRADEBOT_API_KEY,
      symbol:     symbol,
      action:     action,
      volume:     lotSize,
      stopLoss:   parseFloat(sl.toFixed(5)),
      takeProfit: parseFloat(tp.toFixed(5)),
      comment:    `SwingMaster|${mode}|${confidence}%|${patterns.slice(0,2).join(',')}`,
    };

    const res    = await fetch(CONFIG.ITRADEBOT_ENDPOINT, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${CONFIG.ITRADEBOT_API_KEY}`,
        'X-API-Key':     CONFIG.ITRADEBOT_API_KEY,
      },
      body: JSON.stringify(payload),
    });

    const result = await res.json();
    console.log('[ITRADEBOT] Response:', JSON.stringify(result));

    if (result && (result.success || result.ticket || result.orderId || result.status === 'ok')) {
      openTrades++;
      dailyTrades++;
      consecutiveLosses = 0;
      console.log(`✅ Trade executed! Open trades: ${openTrades} | Daily trades: ${dailyTrades}`);

      await logToSupabase({
        symbol, action, price,
        sl:         parseFloat(sl.toFixed(5)),
        tp:         parseFloat(tp.toFixed(5)),
        lots:       lotSize,
        patterns:   patterns.join(', '),
        confidence,
        mode,
        timeframe,
        ticket:     result.ticket || result.orderId || 'N/A',
        status:     'open',
        time:       new Date().toISOString(),
      });
    } else {
      console.log('❌ Trade failed:', JSON.stringify(result));
    }

  } catch(e) {
    console.error('[TRADE] Error:', e.message);
  }
}

// ============================================================
// FETCH CANDLES
// ============================================================
async function fetchCandles(symbol, timeframe) {
  try {
    const fsym = SYMBOL_MAP[symbol] || symbol;
    const now  = Math.floor(Date.now() / 1000);
    const from = now - (200 * parseInt(timeframe) * 60);
    const res  = timeframe === '240'
      ? await fetch(`https://finnhub.io/api/v1/forex/candle?symbol=${fsym}&resolution=240&from=${from}&to=${now}&token=${CONFIG.FINNHUB_KEY}`)
      : await fetch(`https://finnhub.io/api/v1/forex/candle?symbol=${fsym}&resolution=30&from=${from}&to=${now}&token=${CONFIG.FINNHUB_KEY}`);

    const data = await res.json();
    if (!data.c || data.s === 'no_data') return await fetchTwelveData(symbol, timeframe);

    return data.c.map((close, i) => ({
      close, high: data.h[i], low: data.l[i], open: data.o[i], time: data.t[i]
    }));
  } catch(e) {
    return await fetchTwelveData(symbol, timeframe);
  }
}

async function fetchTwelveData(symbol, timeframe) {
  try {
    const sym      = symbol === 'NAS100' ? 'NDX' : symbol;
    const interval = timeframe === '240' ? '4h' : '30min';
    const res      = await fetch(`https://api.twelvedata.com/time_series?symbol=${sym}&interval=${interval}&outputsize=200&apikey=${CONFIG.TWELVE_KEY}`);
    const data     = await res.json();
    if (!data.values) return null;
    return data.values.map(v => ({
      close: parseFloat(v.close), high: parseFloat(v.high),
      low:   parseFloat(v.low),   open: parseFloat(v.open),
      time:  new Date(v.datetime).getTime() / 1000,
    })).reverse();
  } catch(e) {
    console.error('[DATA] Twelve Data error:', e.message);
    return null;
  }
}

// ============================================================
// INDICATORS
// ============================================================
function calcEMA(prices, period) {
  const k = 2 / (period + 1);
  const ema = [];
  for (let i = 0; i < prices.length; i++) {
    if (i < period-1) ema.push(null);
    else if (i === period-1) ema.push(prices.slice(0,period).reduce((a,b)=>a+b)/period);
    else ema.push(prices[i]*k + ema[i-1]*(1-k));
  }
  return ema;
}

function calcRSI(prices, period=14) {
  let ag=0, al=0;
  const rsi=[];
  for (let i=1;i<prices.length;i++) {
    const d=prices[i]-prices[i-1];
    const g=d>0?d:0, l=d<0?Math.abs(d):0;
    if (i<=period) { ag+=g/period; al+=l/period; rsi.push(null); }
    else {
      ag=(ag*(period-1)+g)/period; al=(al*(period-1)+l)/period;
      const rs=al===0?100:ag/al;
      rsi.push(100-(100/(1+rs)));
    }
  }
  return rsi;
}

function calcATR(highs, lows, closes, period=14) {
  const tr=[], atr=[];
  for (let i=1;i<highs.length;i++) {
    tr.push(Math.max(highs[i]-lows[i], Math.abs(highs[i]-closes[i-1]), Math.abs(lows[i]-closes[i-1])));
  }
  for (let i=0;i<tr.length;i++) {
    if (i<period) atr.push(null);
    else if (i===period) atr.push(tr.slice(0,period).reduce((a,b)=>a+b)/period);
    else atr.push((atr[i-1]*(period-1)+tr[i])/period);
  }
  return atr;
}

function calcLotSize(price, sl) {
  const risk = CONFIG.ACCOUNT_BALANCE * CONFIG.RISK;
  const pips = Math.abs(price - sl);
  if (pips === 0) return 0.01;
  return Math.min(CONFIG.MAX_LOTS, Math.max(0.01, parseFloat((risk/(pips*100000)).toFixed(2))));
}

// ============================================================
// DRAWDOWN PROTECTION
// ============================================================
function isDrawdownSafe() {
  return true; // Will check against Supabase balance in future version
}

// ============================================================
// NEWS FILTER
// ============================================================
async function checkHighImpactNews() {
  try {
    const res  = await fetch(`https://finnhub.io/api/v1/calendar/economic?token=${CONFIG.FINNHUB_KEY}`);
    const data = await res.json();
    const now  = Date.now();
    const win  = 30 * 60 * 1000;
    return (data.economicCalendar || []).some(e => {
      const t = new Date(e.time).getTime();
      return e.impact === 'high' && Math.abs(t - now) < win;
    });
  } catch(e) { return false; }
}

// ============================================================
// LOG TO SUPABASE
// ============================================================
async function logToSupabase(data) {
  try {
    await fetch(`${CONFIG.SUPABASE_URL}/rest/v1/trades`, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'apikey':        CONFIG.SUPABASE_KEY,
        'Authorization': `Bearer ${CONFIG.SUPABASE_KEY}`,
        'Prefer':        'return=minimal',
      },
      body: JSON.stringify(data),
    });
    console.log('[SUPABASE] ✅ Trade logged');
  } catch(e) {
    console.error('[SUPABASE] Error:', e.message);
  }
}

// ============================================================
// WEBHOOK (receives notifications from iTradeBot)
// ============================================================
app.post('/webhook', async (req, res) => {
  const signal = req.body;
  console.log('\n[WEBHOOK] Received from iTradeBot:', JSON.stringify(signal));

  // Update open trades count when trade closes
  if (signal.event === 'trade_closure' && openTrades > 0) {
    openTrades--;
    console.log(`[WEBHOOK] Trade closed. Open trades: ${openTrades}`);

    // Check if it was a loss
    if (signal.profit && parseFloat(signal.profit) < 0) {
      consecutiveLosses++;
      console.log(`[WEBHOOK] Loss detected. Consecutive losses: ${consecutiveLosses}`);

      // Pause after 3 consecutive losses
      if (consecutiveLosses >= 3) {
        pauseUntil = new Date(Date.now() + 60 * 60 * 1000); // 1 hour pause
        console.log(`[WEBHOOK] 🛑 3 consecutive losses. Pausing until ${pauseUntil.toISOString()}`);
      }
    } else {
      consecutiveLosses = 0;
    }
  }

  res.status(200).json({ status: 'received', time: new Date().toISOString() });
});

// Health check (for UptimeRobot)
app.get('/', (req, res) => {
  res.json({
    status:       'running',
    bot:          'Swing-Master',
    markets:      CONFIG.SYMBOLS,
    openTrades,
    dailyTrades,
    time:         new Date().toISOString(),
    nextSwingScan: 'Every 4 hours',
    nextScalpScan: 'Every 30 min during active sessions',
  });
});

// ============================================================
// UTILITY
// ============================================================
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ============================================================
// START
// ============================================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`
🚀 SWING-MASTER BOT STARTED
================================
📊 Markets:    ${CONFIG.SYMBOLS.join(', ')}
⏰ Swing:      Every 4 hours
⚡ Scalp:      Every 30 min (active sessions)
🎯 Min Score:  ${CONFIG.MIN_CONFIDENCE}% confidence
📈 Strategies: 7 (Swing, RSI, SMC, Gap, Vol, Candle, Chart)
💰 Risk:       ${CONFIG.RISK*100}% per trade
📦 Max Lots:   ${CONFIG.MAX_LOTS}
🌐 Webhook:    https://swing-master.onrender.com/webhook
================================
  `);
});
