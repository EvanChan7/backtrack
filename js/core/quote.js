/* ============================================================
   core/quote.js — 行情/收益计算（纯函数）
   规则集中在这里，列表与详情抽屉共用同一套口径。
   ============================================================ */
(function (BT) {
    'use strict';

    var isNum = BT.util.isNum;

    /** 一条行情记录是否可用（必须有正的价格） */
    function isValidPrice(record) {
        return !!record && isNum(record.price) && Number(record.price) > 0;
    }

    /** 单日涨跌幅：优先用已记录的 change，缺失时用 price/prevClose 现算 */
    function dailyChange(record) {
        if (!isValidPrice(record)) return null;
        if (isNum(record.change)) return Number(record.change);
        if (isNum(record.prevClose) && Number(record.prevClose) > 0) {
            return (Number(record.price) / Number(record.prevClose) - 1) * 100;
        }
        return null;
    }

    /**
     * 汇总一只标的的收益指标。
     * - cumulative 以「首个有效价格」为基准
     * - today 只读最后一个槽位，绝不拿前一日涨跌幅冒充今日
     * - daysTracked = 槽位数 - 1（推荐日算 D0）
     */
    function returnsOf(stock) {
        var track = Array.isArray(stock && stock.track) ? stock.track : [];
        var valid = track.filter(isValidPrice);

        if (!valid.length) {
            return {
                track: track,
                validTrack: [],
                validCount: 0,
                daysTracked: Math.max(0, track.length - 1),
                today: null,
                cumulative: null
            };
        }

        var first = track[0];
        var latestValid = valid[valid.length - 1];
        var cumulative = isValidPrice(first)
            ? (Number(latestValid.price) / Number(first.price) - 1) * 100
            : null;
        var latestSlot = track[track.length - 1];

        return {
            track: track,
            validTrack: valid,
            validCount: valid.length,
            daysTracked: Math.max(0, track.length - 1),
            today: dailyChange(latestSlot),
            cumulative: cumulative
        };
    }

    /** 涨跌 → 文本颜色类名 */
    function trendClass(value) {
        if (!isNum(value)) return 'neutral';
        var n = Number(value);
        return n > 0 ? 'text-up' : n < 0 ? 'text-down' : 'neutral';
    }

    /* ---------------- 相对成本价的口径 ----------------
       成本价 = 推荐日（D0）收盘价。下面三个指标全部以它为分母，
       回答的是「从建仓那一刻起，这笔持仓赚过多少、亏过多少」。 */

    /** 成本价：首个有效收盘价 */
    function basePrice(track) {
        var list = Array.isArray(track) ? track : [];
        for (var i = 0; i < list.length; i++) {
            if (isValidPrice(list[i])) return Number(list[i].price);
        }
        return null;
    }

    /** 任意价格相对成本价的百分比 */
    function pctFrom(value, base) {
        if (!isNum(value) || !isNum(base) || Number(base) <= 0) return null;
        return (Number(value) / Number(base) - 1) * 100;
    }

    /**
     * 做T逐笔台账：建仓之后（D1 起）每天按「当日最高价卖出、次日开盘价买回」记一笔。
     *
     *     单笔收益率 = (卖出价 - 买回价) / 买回价      ← 分母是买回价（买回同等股数动用的资金）
     *
     * 最后一天没有次日开盘，按「当日收盘价买回」（用户口径）。
     * 次日记录缺失或无效时同样退回首日收盘，保证最后一段也能落账。
     *
     * 为什么从 D1 起：D0 的最高价发生在收盘建仓之前，那根上影线跟这笔持仓无关。
     *
     * 注意两个数必须落在同一个分母上：D2 的「开盘 -0.99%」是相对 D1 收盘，
     * D1 的「最高 +3.96%」是相对 D1 前收 —— 直接拿百分比相减会算出 5% 这种
     * 不存在的收益。所以这里一律用绝对价格相除，天然同基准。
     */
    function tTradeLedger(track) {
        var list = Array.isArray(track) ? track : [];
        if (!basePrice(list)) return null;

        var ledger = [];

        for (var i = 1; i < list.length; i++) {
            var day = list[i];
            if (!isValidPrice(day)) continue;
            if (!isNum(day.high) || Number(day.high) <= 0) continue;

            var sell = Number(day.high);
            var next = list[i + 1];
            var buy = null;
            var buyDate = day.date;
            var buyKind = 'close';

            if (next && isValidPrice(next) && isNum(next.open) && Number(next.open) > 0) {
                buy = Number(next.open);
                buyDate = next.date;
                buyKind = 'nextOpen';
            } else if (isValidPrice(day)) {
                buy = Number(day.price);      // 最后一天 / 次日无数据：当日收盘买回
            }

            if (!buy || buy <= 0) continue;

            ledger.push({
                day: i,
                sellDate: day.date,
                sell: sell,
                buyDate: buyDate,
                buy: buy,
                buyKind: buyKind,
                pct: (sell - buy) / buy * 100
            });
        }

        return ledger;
    }

    /**
     * 做T累计收益 —— 【方案A：复利累计】
     *
     *     累计 = ∏(1 + 单笔收益率) - 1
     *
     * 不复用「单利相加」（方案B）：每笔 T 赚到的钱会买回更多股数，
     * 第二天的差价是建立在放大后的仓位上的，相加会低估。
     * 用本文件末尾的 printTTrade() 可以把两种口径同时打出来核对。
     *
     * 手续费、印花税、滑点都不计 —— 这是理论天花板，不是可落地收益。
     */
    function tTradeGain(track) {
        var ledger = tTradeLedger(track);
        if (!ledger) return null;
        if (!ledger.length) return 0;     // 刚建仓、还没有 D1：做T收益就是 0

        var factor = 1;
        for (var i = 0; i < ledger.length; i++) {
            factor *= 1 + ledger[i].pct / 100;
        }
        return (factor - 1) * 100;
    }

    /**
     * 最大回撤：按时间从早到晚（D1 → Dn）遍历，维护「历史最高净值」，
     * 逐点计算相对该峰值的回撤，取最深的那一个。
     *
     * 关键点（上一版的错就在这）：
     *   1. 峰值必须由「最高价」参与 —— 只喂收盘价和最低价，D1 盘中冲到
     *      +3.96% 这一段永远进不了峰值，回撤会被系统性低估。
     *   2. 峰值只能来自「当前时刻之前」。绝不能拿全期最高点去减更早的谷底。
     *
     * 一天的遍历顺序取 开 → 高 → 低 → 收：开与收的先后是确定的，
     * 最高与最低的先后只有分时才知道，按「高在低前」处理是偏保守的读法
     * （会得到更大的回撤），与行情软件的日内极值口径一致。
     *
     * 基准 = D0 收盘（建仓价）；全程没跌破峰值时返回 0，不回填正数。
     */
    function maxDrawdown(track) {
        var list = Array.isArray(track) ? track : [];
        var base = basePrice(list);
        if (!base) return null;

        var ORDER = ['open', 'high', 'low', 'price'];
        var peak = null;
        var worst = 0;

        for (var i = 1; i < list.length; i++) {
            var record = list[i];
            if (!isValidPrice(record)) continue;

            for (var k = 0; k < ORDER.length; k++) {
                var value = record[ORDER[k]];
                if (!isNum(value) || Number(value) <= 0) continue;

                var net = Number(value) / base;
                if (peak === null || net > peak) peak = net;

                var dd = (net / peak - 1) * 100;
                if (dd < worst) worst = dd;
            }
        }

        return worst;
    }

    /**
     * 把做T逐笔明细打到控制台，方便手算核对：
     *   BT.quote.printTTrade(BT.store.locateStock(id).stock)
     * 详情抽屉每次打开会自动调用一次（收起在一个 group 里，不吵）。
     */
    function printTTrade(stockOrTrack) {
        var track = Array.isArray(stockOrTrack)
            ? stockOrTrack
            : (stockOrTrack && stockOrTrack.track);
        var ledger = tTradeLedger(track);
        if (!ledger) return null;
        if (!ledger.length) return [];

        var sum = 0;
        var factor = 1;
        var table = ledger.map(function (item) {
            sum += item.pct;
            factor *= 1 + item.pct / 100;
            return {
                '卖出日': item.sellDate,
                '卖出(最高)': item.sell.toFixed(2),
                '买回日': item.buyDate,
                '买回': item.buy.toFixed(2),
                '买回取自': item.buyKind === 'nextOpen' ? '次日开盘' : '当日收盘',
                '单笔': item.pct.toFixed(2) + '%'
            };
        });

        if (window.console) {
            var label = '做T明细 · 复利 ' + ((factor - 1) * 100).toFixed(2) + '%'
                + ' · 单利 ' + sum.toFixed(2) + '%';
            if (console.groupCollapsed) console.groupCollapsed(label);
            if (console.table) console.table(table);
            if (console.groupEnd) console.groupEnd();
        }

        return ledger;
    }

    /** 详情页 / 统计页共用的一整套指标，口径只在这里定义一次 */
    function metricsOf(stock) {
        var base = returnsOf(stock);
        return {
            track: base.track,
            validCount: base.validCount,
            daysTracked: base.daysTracked,
            today: base.today,
            cumulative: base.cumulative,
            ttrade: base.validCount ? tTradeGain(base.track) : null,
            drawdown: base.validCount ? maxDrawdown(base.track) : null
        };
    }

    BT.quote = {
        isValidPrice: isValidPrice,
        dailyChange: dailyChange,
        returnsOf: returnsOf,
        trendClass: trendClass,
        basePrice: basePrice,
        pctFrom: pctFrom,
        tTradeGain: tTradeGain,
        tTradeLedger: tTradeLedger,
        printTTrade: printTTrade,
        maxDrawdown: maxDrawdown,
        metricsOf: metricsOf
    };
})(window.BT);
