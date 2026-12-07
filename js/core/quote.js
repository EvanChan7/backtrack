/* ============================================================
   core/quote.js — 行情/收益计算（纯函数）
   规则集中在这里，列表与详情抽屉共用同一套口径。
   ============================================================ */
(function (BT) {
    'use strict';

    var isNum = BT.util.isNum;

    /* ---------------- 追踪窗口 ----------------
       一只标的只看 D0…D15（观察日 D0 + 建仓日 + 之后的交易日 = 16 根）。
       到 D15 就截止：再往后既不取数也不入库，仓库不会被无限拉长，
       统计口径也固定在「D15 之前的表现」这一件事上。
       改这个数字，取数截止、标签、统计分母会一起跟着变。 */
    var TRACK_DAYS = 15;

    /* ---------------- 建仓日设置 ----------------
       建仓日可自由设为 D0 / D1 / D2：以该日收盘价作为建仓价。
       默认 D1（观察日次日收盘建仓）—— 历史口径。
       设置只存在本机 localStorage，改动立即生效：
       累计收益、最高累计、最大回撤、达标统计全部按新基准重算。 */
    var ENTRY_DAY_KEY = 'bt.entryDay';
    var ENTRY_DAY_MIN = 0;
    var ENTRY_DAY_MAX = 2;
    var entryDay = (function () {
        try {
            var n = parseInt(localStorage.getItem(ENTRY_DAY_KEY), 10);
            if (n >= ENTRY_DAY_MIN && n <= ENTRY_DAY_MAX) return n;
        } catch (error) { /* file:// / 隐私模式：用默认值 */ }
        return 1;
    })();

    /** 当前建仓日（track 下标）：0 / 1 / 2 */
    function entryDayIndex() { return entryDay; }

    /** 修改建仓日并持久化；返回实际生效的值。非法值不动现状 */
    function setEntryDay(day) {
        var n = Number(day);
        if (!(n >= ENTRY_DAY_MIN && n <= ENTRY_DAY_MAX) || n === entryDay) return entryDay;
        entryDay = n;
        try { localStorage.setItem(ENTRY_DAY_KEY, String(n)); } catch (error) { /* 仅本次会话生效 */ }
        return entryDay;
    }

    /** 把任意长度的序列裁进追踪窗口；越界的尾巴直接丢掉 */
    function clampTrack(track) {
        var list = Array.isArray(track) ? track : [];
        return list.length > TRACK_DAYS + 1 ? list.slice(0, TRACK_DAYS + 1) : list;
    }

    /** 这条序列是否已经走完整个窗口（等价于「已截止，不再更新」） */
    function isFinished(track) {
        var list = Array.isArray(track) ? track : [];
        return list.length >= TRACK_DAYS + 1;
    }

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
     * - cumulative 以「建仓价（建仓日收盘价）」为基准
     * - today 只读最后一个槽位，绝不拿前一日涨跌幅冒充今日
     * - daysTracked = 槽位数 - 1（观察日算 D0，同时也是持有的天数）
     * - ended 表示已经走到 D15 截止，today 那一格是 D15 当天而不是「今天」
     */
    function returnsOf(stock) {
        var track = clampTrack(stock && stock.track);
        var valid = track.filter(isValidPrice);

        if (!valid.length) {
            return {
                track: track,
                validTrack: [],
                validCount: 0,
                daysTracked: Math.max(0, track.length - 1),
                ended: isFinished(track),
                today: null,
                cumulative: null
            };
        }

        var latestValid = valid[valid.length - 1];
        var entry = entryPrice(track);
        var cumulative = entry
            ? (Number(latestValid.price) / entry - 1) * 100
            : null;
        var latestSlot = track[track.length - 1];

        return {
            track: track,
            validTrack: valid,
            validCount: valid.length,
            daysTracked: Math.max(0, track.length - 1),
            ended: isFinished(track),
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

    /* ---------------- 建仓价口径 ----------------
       D0 是「加入观察的第一天」，建仓日可在设置里自由指定为 D0 / D1 / D2，
       按该日收盘价买入，所以成本价 = 建仓日的收盘价（默认 D1）。

       下面所有「相对成本」的指标都以它为分母：
       累计收益、达标档位、最大回撤、盘中最高涨幅。

       还没走到建仓日时还没有建仓价 → 返回 null，
       相关指标一律显示「—」，绝不拿观察日收盘价冒充。 */

    /**
     * 建仓价：建仓日（设置里指定的 D0/D1/D2）的收盘价。
     * 还没走到建仓日、或当日没有有效收盘价时返回 null。
     */
    function entryPrice(track) {
        var list = clampTrack(track);
        var record = list[entryDay];
        if (!record || !isValidPrice(record)) return null;
        return Number(record.price);
    }

    /** 任意价格相对建仓价的百分比 */
    function pctFrom(value, base) {
        if (!isNum(value) || !isNum(base) || Number(base) <= 0) return null;
        return (Number(value) / Number(base) - 1) * 100;
    }

    /**
     * 某一天「盘中最高价」相对建仓价的涨幅。
     *
     *     最高涨幅 = (当日最高价 / 建仓价 - 1) × 100%
     *
     * 与 gainAt 的区别：gainAt 看的是收盘落点，这里看的是那天冲到过的最高点 ——
     * 浮盈峰值，不是能拿到的收益。
     *
     * 没走到那一天、或那天没拿到最高价 → null（既不算达标也不进分母）。
     */
    function highGainAt(stock, day) {
        var track = clampTrack(stock && stock.track);
        var base = entryPrice(track);
        if (!base) return null;
        var record = track[day];
        if (!record || !isNum(record.high) || Number(record.high) <= 0) return null;
        return (Number(record.high) / base - 1) * 100;
    }

    /**
     * 最新收盘价：track 从前往后走，取最后一个有效收盘。
     * D15 截止后不再拉行情，这里自然停在截止日那天的收盘价上。
     * 列表行与检索卡共用这一支笔，两处数字不会打架。
     */
    function lastPriceOf(stock) {
        var track = stock && Array.isArray(stock.track) ? stock.track : [];
        for (var i = track.length - 1; i >= 0; i--) {
            var record = track[i];
            if (record && isNum(record.price) && Number(record.price) > 0) return Number(record.price);
        }
        return null;
    }

    /**
     * 某一根 K 线的「日内基准」= 该交易日的前收盘价。
     * 优先取记录自带的 prevClose；缺失时退回它前面最近一条有效收盘。
     * 详情页四格（开盘/最高/最低/收盘）与最高累计共用这一个基准，
     * 两处数字才不会打架。
     */
    function sessionBase(list, index) {
        var record = list[index];
        var prev = record && record.prevClose;
        if (isNum(prev) && Number(prev) > 0) return Number(prev);

        for (var k = index - 1; k >= 0; k--) {
            if (isValidPrice(list[k])) return Number(list[k].price);
        }
        return null;
    }

    /**
     * 最高累计台账：建仓之后每天记一笔「当天最高价相对前收的涨幅」。
     *
     *     当日最高% = (当日最高价 - 当日前收) / 当日前收 × 100%
     *
     * 就是详情页四格里「最高」那一格的百分比，一天一个，原样取出来。
     *
     * 为什么从建仓日起：建仓日之前只是观察，还没买入，
     * 那些天的行情跟这笔持仓无关。
     */
    function highCumLedger(track) {
        var list = clampTrack(track);
        if (!entryPrice(list)) return null;

        var ledger = [];

        for (var i = entryDayIndex(); i < list.length; i++) {
            var day = list[i];
            if (!isValidPrice(day)) continue;
            if (!isNum(day.high) || Number(day.high) <= 0) continue;

            var base = sessionBase(list, i);
            if (!base) continue;

            var high = Number(day.high);
            ledger.push({
                day: i,
                date: day.date,
                high: high,
                base: base,
                pct: (high / base - 1) * 100
            });
        }

        return ledger;
    }

    /**
     * 最高累计 —— 【D1…D15 每天那个「最高%」直接相加】
     *
     *     合计 = Σ (当日最高价 / 当日前收 - 1)
     *
     * 用户口径原话：「把每一天的那个最高百分比相加就等于最高累计」。
     * 所以这里连成本价都不参与：每一格取的就是四格里「最高」那个数，
     * 逐日加起来，一个点都不重算、不复利、不折算。
     *
     * 它不是「能拿到手的收益」，而是「这 15 天里每天冲高那一截叠加起来有多厚」。
     * 手续费、滑点不计。
     */
    function highCumSum(track) {
        var ledger = highCumLedger(track);
        if (!ledger) return null;
        if (!ledger.length) return 0;     // 刚建仓、还没有 D1

        var sum = 0;
        for (var i = 0; i < ledger.length; i++) sum += ledger[i].pct;
        return sum;
    }

    /**
     * 最大回撤：建仓（建仓日收盘）之后按时间从早到晚遍历，
     * 维护「历史最高净值」，逐点计算相对该峰值的回撤，取最深的那一个。
     *
     * 关键点（上一版的错就在这）：
     *   1. 峰值必须由「最高价」参与 —— 只喂收盘价和最低价，D2 盘中冲到
     *      +3.96% 这一段永远进不了峰值，回撤会被系统性低估。
     *   2. 峰值只能来自「当前时刻之前」。绝不能拿全期最高点去减更早的谷底。
     *
     * 一天的遍历顺序取 开 → 高 → 低 → 收：开与收的先后是确定的，
     * 最高与最低的先后只有分时才知道，按「高在低前」处理是偏保守的读法
     * （会得到更大的回撤），与行情软件的日内极值口径一致。
     *
     * 基准 = 建仓价（建仓日收盘价，见 entryDayIndex）。建仓当天：买在收盘价，
     * 这一天的开盘/最高/最低都发生在买入之前，不属于持仓期，
     * 所以建仓日只留「收盘」（净值 1），既不抬峰值也不砸回撤；
     * 真正的回撤从下一个交易日起算。
     * 全程没跌破峰值时返回 0，不回填正数。
     */
    function maxDrawdown(track) {
        var list = clampTrack(track);
        var base = entryPrice(list);
        if (!base) return null;

        var peak = 1;      // 建仓价本身，净值就是 1
        var worst = 0;

        for (var i = entryDayIndex(); i < list.length; i++) {
            var record = list[i];
            if (!isValidPrice(record)) continue;

            /* 建仓日：买在收盘价，当天盘中都在买入之前。
               「收盘」= 建仓价本身，净值就是 1，不产生峰值也不产生回撤，
               这一格留着只是为了口径完整，等价于跳过。 */
            var order = (i === entryDayIndex()) ? ['price'] : ['open', 'high', 'low', 'price'];

            for (var k = 0; k < order.length; k++) {
                var value = record[order[k]];
                if (!isNum(value) || Number(value) <= 0) continue;

                var net = Number(value) / base;
                if (net > peak) peak = net;

                var dd = (net / peak - 1) * 100;
                if (dd < worst) worst = dd;
            }
        }

        return worst;
    }

    /**
     * 把最高累计逐笔打到控制台，方便手算核对：
     *   BT.quote.printHighCum(BT.store.locateStock(id).stock)
     * 详情抽屉每次打开会自动调用一次（收起在一个 group 里，不吵）。
     */
    function printHighCum(stockOrTrack) {
        var track = Array.isArray(stockOrTrack)
            ? stockOrTrack
            : (stockOrTrack && stockOrTrack.track);
        var ledger = highCumLedger(track);
        if (!ledger) return null;
        if (!ledger.length) return [];

        var sum = 0;
        var table = ledger.map(function (item) {
            sum += item.pct;
            return {
                '日期': item.date,
                '前收': item.base.toFixed(2),
                '最高价': item.high.toFixed(2),
                '当日最高': item.pct.toFixed(2) + '%',
                '累计': sum.toFixed(2) + '%'
            };
        });

        if (window.console) {
            var label = '最高累计 · D' + ledger[0].day + '–D' + ledger[ledger.length - 1].day
                + ' 逐日相加 ' + sum.toFixed(2) + '%';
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
            ended: base.ended,
            today: base.today,
            cumulative: base.cumulative,
            /* 持仓还没开始（没走到 D1）时这两个都是 null，页面显示「—」 */
            highCum: highCumSum(base.track),
            drawdown: maxDrawdown(base.track)
        };
    }

    BT.quote = {
        TRACK_DAYS: TRACK_DAYS,
        entryDayIndex: entryDayIndex,
        setEntryDay: setEntryDay,
        clampTrack: clampTrack,
        isFinished: isFinished,
        isValidPrice: isValidPrice,
        dailyChange: dailyChange,
        returnsOf: returnsOf,
        trendClass: trendClass,
        entryPrice: entryPrice,
        pctFrom: pctFrom,
        highGainAt: highGainAt,
        sessionBase: sessionBase,
        lastPriceOf: lastPriceOf,
        highCumLedger: highCumLedger,
        highCumSum: highCumSum,
        printHighCum: printHighCum,
        maxDrawdown: maxDrawdown,
        metricsOf: metricsOf
    };
})(window.BT);
