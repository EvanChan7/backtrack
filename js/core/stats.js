/* ============================================================
   core/stats.js — 达标统计（纯函数）
   ------------------------------------------------------------
   两族口径，共用「以推荐日 D0 收盘价为基准」这一条规则：
     正向（up）   : D3 > +5% / D5 > +10% / D10 > +15% / D15 > +20%
     反向（down） : D3 < -5% / D5 < -10% / D10 < -15% / D15 < -20%
   track 的下标就是 D0/D1/D2…，基准恒为 D0 收盘价。
   数据不足（还没走到那天 / 那天没有有效收盘）时既不算达标也不进分母，
   绝不补 0 冒充「没达标」。
   ============================================================ */
(function (BT) {
    'use strict';

    var quote = BT.quote;

    var UP_LEVELS = [
        { id: 'up:D2', key: 'D2', family: 'up', day: 2, threshold: 2, range: 'D0–D2', rule: '收盘 > +2%' },
        { id: 'up:D3', key: 'D3', family: 'up', day: 3, threshold: 5, range: 'D0–D3', rule: '收盘 > +5%' },
        { id: 'up:D5', key: 'D5', family: 'up', day: 5, threshold: 10, range: 'D0–D5', rule: '收盘 > +10%' },
        { id: 'up:D10', key: 'D10', family: 'up', day: 10, threshold: 15, range: 'D0–D10', rule: '收盘 > +15%' },
        { id: 'up:D15', key: 'D15', family: 'up', day: 15, threshold: 20, range: 'D0–D15', rule: '收盘 > +20%' }
    ];

    var DOWN_LEVELS = [
        { id: 'down:D2', key: 'D2', family: 'down', day: 2, threshold: -2, range: 'D0–D2', rule: '收盘 < -2%' },
        { id: 'down:D3', key: 'D3', family: 'down', day: 3, threshold: -5, range: 'D0–D3', rule: '收盘 < -5%' },
        { id: 'down:D5', key: 'D5', family: 'down', day: 5, threshold: -10, range: 'D0–D5', rule: '收盘 < -10%' },
        { id: 'down:D10', key: 'D10', family: 'down', day: 10, threshold: -15, range: 'D0–D10', rule: '收盘 < -15%' },
        { id: 'down:D15', key: 'D15', family: 'down', day: 15, threshold: -20, range: 'D0–D15', rule: '收盘 < -20%' }
    ];

    function levelsFor(family) {
        return family === 'down' ? DOWN_LEVELS : UP_LEVELS;
    }

    /** 某只标的在第 day 天（D0 起算）相对 D0 收盘的真实累计涨幅 */
    function gainAt(stock, day) {
        var base = quote.basePrice(stock && stock.track);
        if (!base) return null;
        var track = stock && Array.isArray(stock.track) ? stock.track : [];
        var record = track[day];
        if (!quote.isValidPrice(record)) return null;
        return quote.pctFrom(record.price, base);
    }

    /** 第 day 天是否有可用的收盘价（决定这只股票进不进该档的分母） */
    function hasDay(stock, day) {
        return gainAt(stock, day) !== null;
    }

    function reached(level, gain) {
        if (gain === null) return false;
        return level.family === 'down' ? gain < level.threshold : gain > level.threshold;
    }

    /** 一只标的当前满足的全部档位（默认只算正向） */
    function levelsOf(stock, family) {
        var list = levelsFor(family);
        var result = [];
        for (var i = 0; i < list.length; i++) {
            var gain = gainAt(stock, list[i].day);
            if (reached(list[i], gain)) {
                result.push({
                    id: list[i].id,
                    key: list[i].key,
                    family: list[i].family,
                    day: list[i].day,
                    threshold: list[i].threshold,
                    range: list[i].range,
                    rule: list[i].rule,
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

    /**
     * 单档统计：count 达标只数，sample 可统计样本（走到了这一天且有收盘价），
     * rate 命中率 = count / sample。样本为 0 时 rate 给 null，页面显示「—」。
     */
    function tallyOf(stocks, level) {
        var list = Array.isArray(stocks) ? stocks : [];
        var count = 0;
        var sample = 0;

        list.forEach(function (stock) {
            var gain = gainAt(stock, level.day);
            if (gain === null) return;
            sample++;
            if (reached(level, gain)) count++;
        });

        return {
            count: count,
            sample: sample,
            rate: sample ? (count / sample) * 100 : null
        };
    }

    /** 四档各自的达标只数（正向 / 反向各一份） */
    function countsOf(stocks, family) {
        var result = {};
        levelsFor(family).forEach(function (level) {
            result[level.id] = tallyOf(stocks, level).count;
        });
        return result;
    }

    function mean(list) {
        if (!list.length) return null;
        var sum = 0;
        for (var i = 0; i < list.length; i++) sum += list[i];
        return sum / list.length;
    }

    /**
     * 组合概览：平均收盘累计 / 胜率 / 平均最高累计 / 平均最大回撤 + 最好最差个股。
     * 只统计拿到行情的标的，没行情的既不进分子也不进分母。
     */
    function summaryOf(stocks) {
        var list = Array.isArray(stocks) ? stocks : [];
        var cums = [];
        var highs = [];
        var draws = [];
        var winners = 0;
        var best = null;
        var worst = null;

        list.forEach(function (stock) {
            var m = quote.metricsOf(stock);
            if (m.cumulative === null) return;

            cums.push(m.cumulative);
            if (m.highCum !== null) highs.push(m.highCum);
            if (m.drawdown !== null) draws.push(m.drawdown);
            if (m.cumulative > 0) winners++;

            if (!best || m.cumulative > best.gain) best = { stock: stock, gain: m.cumulative };
            if (!worst || m.cumulative < worst.gain) worst = { stock: stock, gain: m.cumulative };
        });

        return {
            total: list.length,
            tracked: cums.length,
            avgCumulative: mean(cums),
            avgHighCum: mean(highs),
            avgDrawdown: mean(draws),
            winRate: cums.length ? (winners / cums.length) * 100 : null,
            winners: winners,
            losers: cums.length - winners,
            best: best,
            worst: worst
        };
    }

    BT.statsCore = {
        UP_LEVELS: UP_LEVELS,
        DOWN_LEVELS: DOWN_LEVELS,
        get LEVELS() { return UP_LEVELS; },
        levelsFor: levelsFor,
        gainAt: gainAt,
        hasDay: hasDay,
        reached: reached,
        levelsOf: levelsOf,
        badgesOf: badgesOf,
        tallyOf: tallyOf,
        countsOf: countsOf,
        summaryOf: summaryOf
    };
})(window.BT);
