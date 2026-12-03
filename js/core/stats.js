/* ============================================================
   core/stats.js — 达标统计（纯函数）
   ------------------------------------------------------------
   四档口径统一在这里：
     D3  : D0→D3 收盘累计涨幅 > 5%
     D5  : D0→D5 收盘累计涨幅 > 10%
     D10 : D0→D10 收盘累计涨幅 > 15%
     D15 : D0→D15 收盘累计涨幅 > 20%
   track 的下标就是 D0/D1/D2…，基准恒为 D0 收盘价。
   数据不足（还没走到那天 / 那天没有有效收盘）时不算达标，绝不补 0。
   ============================================================ */
(function (BT) {
    'use strict';

    var quote = BT.quote;

    var LEVELS = [
        { key: 'D3', day: 3, min: 5, range: 'D0–D3', rule: '收盘累计 > 5%' },
        { key: 'D5', day: 5, min: 10, range: 'D0–D5', rule: '收盘累计 > 10%' },
        { key: 'D10', day: 10, min: 15, range: 'D0–D10', rule: '收盘累计 > 15%' },
        { key: 'D15', day: 15, min: 20, range: 'D0–D15', rule: '收盘累计 > 20%' }
    ];

    /** D0 收盘价：没有有效价格就无法计算任何档位 */
    function basePrice(stock) {
        var track = stock && Array.isArray(stock.track) ? stock.track : [];
        for (var i = 0; i < track.length; i++) {
            if (quote.isValidPrice(track[i])) return Number(track[i].price);
        }
        return null;
    }

    /** 某只标的在第 day 天（D0 起算）相对 D0 收盘的真实累计涨幅 */
    function gainAt(stock, day) {
        var base = basePrice(stock);
        if (!base) return null;
        var track = stock && Array.isArray(stock.track) ? stock.track : [];
        var record = track[day];
        if (!quote.isValidPrice(record)) return null;
        return (Number(record.price) / base - 1) * 100;
    }

    /** 一只标的当前满足的全部档位（按 D3→D15 顺序） */
    function levelsOf(stock) {
        var result = [];
        for (var i = 0; i < LEVELS.length; i++) {
            var level = LEVELS[i];
            var gain = gainAt(stock, level.day);
            if (gain !== null && gain > level.min) {
                result.push({
                    key: level.key,
                    day: level.day,
                    min: level.min,
                    range: level.range,
                    rule: level.rule,
                    gain: gain
                });
            }
        }
        return result;
    }

    /** 一组标的里出现过的档位标签（去重，供日期卡片角标使用） */
    function badgesOf(stocks) {
        var list = Array.isArray(stocks) ? stocks : [];
        var seen = Object.create(null);
        var result = [];
        list.forEach(function (stock) {
            levelsOf(stock).forEach(function (level) {
                if (seen[level.key]) return;
                seen[level.key] = true;
                result.push(level);
            });
        });
        return result;
    }

    /** 四档各自的达标只数 */
    function countsOf(stocks) {
        var result = {};
        LEVELS.forEach(function (level) { result[level.key] = 0; });
        (Array.isArray(stocks) ? stocks : []).forEach(function (stock) {
            levelsOf(stock).forEach(function (level) { result[level.key]++; });
        });
        return result;
    }

    /** 某档位的达标明细；每只都带上它自己满足的全部档位涨幅 */
    function detailOf(stocks, key) {
        var level = null;
        for (var i = 0; i < LEVELS.length; i++) {
            if (LEVELS[i].key === key) { level = LEVELS[i]; break; }
        }
        if (!level) return { level: null, items: [] };

        var items = [];
        (Array.isArray(stocks) ? stocks : []).forEach(function (entry) {
            /* 统计页传入 { stock, date }，日期卡片角标只传 stock，两种都能用 */
            var stock = entry && entry.stock ? entry.stock : entry;
            var all = levelsOf(stock);
            var own = null;
            for (var j = 0; j < all.length; j++) {
                if (all[j].key === key) { own = all[j]; break; }
            }
            if (own) {
                items.push({
                    stock: stock,
                    date: (entry && entry.date) || (stock && stock.recDate) || '',
                    gain: own.gain,
                    levels: all
                });
            }
        });

        return { level: level, items: items };
    }

    BT.statsCore = {
        LEVELS: LEVELS,
        basePrice: basePrice,
        gainAt: gainAt,
        levelsOf: levelsOf,
        badgesOf: badgesOf,
        countsOf: countsOf,
        detailOf: detailOf
    };
})(window.BT);
