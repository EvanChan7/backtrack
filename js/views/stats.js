/* ============================================================
   views/stats.js — 达标统计视图
   ------------------------------------------------------------
   三块内容，全部围绕「建仓价」这一个基准：
       1. 概览：平均收盘累计 / 胜率 / 平均最高累计 / 平均最大回撤
       2. 极值：当前分组里最好与最差的那只
       3. 正向达标（D2/D3/D5/D10/D15 涨过 2/5/10/15/20%）、
          反向达标（跌过同样的门槛）、D2 盘中最高涨幅六档，
          一行两张卡片
   建仓价 = D1 的最低价：D0 只是加入观察的那天，D1 才是真正的建仓日。
   计算全部来自 core/stats.js，口径与详情页共用 core/quote.js。

   档位卡可点：点开一档，从底部升起这一档的明细列表，
   看清「到底是谁达标了」，行内点进详情抽屉。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var quote = BT.quote;
    var store = BT.store;
    var core = BT.statsCore;

    function container() { return util.el('appContent'); }

    /** 当前分组的全部标的（收藏组走引用，统一用 activeStocks 取） */
    function allStocks() {
        return store.activeStocks().map(function (stock) {
            return { stock: stock, date: stock.recDate || '' };
        });
    }

    /* ---------------- 概览格 ---------------- */
    function kpiHtml(label, value, sub, tone) {
        return '<div class="kpi-card">'
            + '<span class="kpi-label">' + label + '</span>'
            + '<span class="kpi-value ' + tone + '">' + value + '</span>'
            + '<span class="kpi-sub">' + sub + '</span>'
            + '</div>';
    }

    function overviewHtml(summary) {
        var rate = summary.winRate === null ? util.NO_DATA : Math.round(summary.winRate) + '%';

        return '<section class="stats-section">'
            + '<header class="stats-section-head">'
            + '<h3 class="stats-section-title">组合概览</h3>'
            + '<span class="stats-section-desc">以建仓价为基准</span>'
            + '<span class="stats-section-count">' + summary.tracked + ' / ' + summary.total + ' 只已建仓</span>'
            + '</header>'
            + '<div class="stats-grid stats-grid--kpi">'
            + kpiHtml('平均累计', util.formatPercent(summary.avgCumulative),
                '已建仓标的的等权平均', quote.trendClass(summary.avgCumulative))
            + kpiHtml('胜率', rate,
                summary.winners + ' 盈 · ' + summary.losers + ' 亏', 'neutral')
            + kpiHtml('平均最高累计', util.formatPercent(summary.avgHighCum),
                '每日最高%相加', quote.trendClass(summary.avgHighCum))
            + kpiHtml('平均最大回撤', util.formatPercent(summary.avgDrawdown),
                '持有期最低点的平均', quote.trendClass(summary.avgDrawdown))
            + '</div>'
            + extHtml(summary)
            + '</section>';
    }

    /* ---------------- 极值：最好 / 最差 ---------------- */
    function extRow(tag, item) {
        return '<div class="ext-row">'
            + '<span class="ext-tag">' + tag + '</span>'
            + '<span class="ext-name">' + util.escapeHTML(item.stock.name || '未命名标的') + '</span>'
            + '<span class="ext-val ' + quote.trendClass(item.gain) + '">' + util.formatPercent(item.gain) + '</span>'
            + '</div>';
    }

    function extHtml(summary) {
        if (!summary.best) return '';
        var rows = summary.tracked > 1
            ? extRow('最佳', summary.best) + extRow('最差', summary.worst)
            : extRow('最佳', summary.best);
        return '<div class="ext-card">' + rows + '</div>';
    }

    /* ---------------- 档位卡 ----------------
       一张卡只有三级信息：档位 + 门槛（小字）→ 只数（大数字）→ 命中条。
       右侧百分比 = 达标只数 / 样本，样本数就标在百分比下面 ——
       不标出来，127 只配 43% 看起来就是算错了（127/330 明明是 38.5%）。
       整格可点：点开从底部升起这一档的明细列表。0 只的格子退成只读，
       点开一个空列表等于让人白点一次，不如干脆不给可点的暗示。 */
    function cardHtml(level, tally) {
        var rate = tally.rate;
        var width = rate === null ? 0 : Math.max(rate > 0 ? 1.5 : 0, Math.min(100, rate));
        var rateText = rate === null ? util.NO_DATA : Math.round(rate) + '%';
        var dim = tally.count ? '' : ' is-zero';

        return '<button type="button" class="level-card is-' + level.family + dim + '"'
            /* data-id 才是唯一入口：high 维度里六张卡的 key 都是 D2，用 key 找会张冠李戴 */
            + ' data-id="' + util.escapeHTML(level.id) + '"'
            + (tally.count ? '' : ' disabled')
            + ' aria-label="' + util.escapeHTML(level.key + ' ' + level.rule + '，'
                + tally.count + ' 只达标，样本 ' + tally.sample + ' 只，点击查看明细') + '">'
            + '<span class="level-head">'
            + '<span class="level-key">' + util.escapeHTML(level.key) + '</span>'
            + '<span class="level-rule">' + util.escapeHTML(level.rule) + '</span>'
            + '</span>'
            + '<span class="level-figure">'
            /* 只数与单位同处一个行盒，基线才咬得住（不同字体族也不飘） */
            + '<span class="level-num">' + tally.count + '</span>'
            + '<span class="level-rate">'
            + '<span class="level-rate-val">' + rateText + '</span>'
            + '<span class="level-rate-sample">样本 ' + tally.sample + '</span>'
            + '</span>'
            + '</span>'
            + '<span class="level-bar"><span class="level-bar-fill" style="width:' + width.toFixed(1) + '%"></span></span>'
            + '</button>';
    }

    /* 三组统计分区：收盘正向 / 收盘反向 / 盘中最高。
       dot 决定小圆点的颜色：红=涨、绿=跌、橙=盘中冲高。 */
    var SECTIONS = [
        { family: 'up', title: '正向达标', desc: '收盘涨幅超过门槛', dot: '' },
        { family: 'down', title: '反向达标', desc: '收盘跌幅超过门槛', dot: 'is-down' },
        { family: 'high', title: 'D2 盘中最高', desc: '最高涨幅相对建仓价', dot: 'is-high' }
    ];
    function sectionHtml(section, stocks) {
        var family = section.family;
        var levels = core.levelsFor(family);

        return '<section class="stats-section">'
            + '<header class="stats-section-head">'
            + '<span class="stats-dot' + (section.dot ? ' ' + section.dot : '') + '" aria-hidden="true"></span>'
            + '<h3 class="stats-section-title">' + section.title + '</h3>'
            + '<span class="stats-section-desc">' + section.desc + '</span>'
            + '</header>'
            + '<div class="stats-grid stats-grid--levels">'
            + levels.map(function (level) {
                return cardHtml(level, core.tallyOf(stocks, level));
            }).join('')
            + '</div>'
            + '</section>';
    }

    function render() {
        /* 统计口径（不给用户看，记在这里备查）：
           1. 建仓价 = D1 的最低价（D0 只是加入观察的那天，D1 才建仓）；
              追踪到 D15 截止，之后不再收录行情。
           2. 档位卡百分比 = 达标只数 ÷ 样本；样本（标在百分比下方）是已走到该天数
              且有真实收盘价的股票，还没走到那天的既不算达标也不进分母。
           3. 正向看涨过门槛，反向看跌过门槛；点档位卡看达标名单。
           4. 「最高累计」= D1…D15 每天四格里「最高%」（最高价 / 当日前收 - 1）
              逐个相加，不复利、不折算，衡量「每天冲高那一截叠起来有多厚」，
              不是到手收益。
           重渲染（切分组 / 切页）时先把明细面板收掉：
           它里面装的是上一个分组的数据，留着就会说谎 */
        if (BT.levelSheet) BT.levelSheet.close();

        var items = allStocks();
        var stocks = items.map(function (item) { return item.stock; });
        var group = store.activeGroup();
        var groupName = group ? group.name : '当前分组';

        var head = '<header class="view-head">'
            + '<p class="view-eyebrow">当前分组 · ' + util.escapeHTML(groupName) + '</p>'
            + '<div class="view-title-row">'
            + '<h2 class="view-title">达标统计</h2>'
            + '<span class="view-count">' + items.length
            + '<span class="view-count-unit">只</span></span>'
            + '</div>'
            + '</header>';

        if (!items.length) {
            container().innerHTML = '<div class="stats-view">' + head
                + '<div class="empty-card fav-empty">'
                + '<div class="empty-title">「' + util.escapeHTML(groupName) + '」还没有可以统计的标的</div>'
                + '<div class="empty-desc">录入标的并同步行情后，这里会按 D2 / D3 / D5 / D10 / D15 统计涨跌达标情况</div>'
                + '</div>'
                + '</div>';
            return;
        }

        container().innerHTML = '<div class="stats-view">'
            + head
            + overviewHtml(core.summaryOf(stocks))
            + SECTIONS.map(function (section) {
                return sectionHtml(section, stocks);
            }).join('')
            + '</div>';
    }

    function teardown() {
        // 切页 / 重渲染时把明细面板一起收掉，避免它挂在新页面上
        if (BT.levelSheet) BT.levelSheet.close();
    }

    /* 事件挂在 #appContent 上、只绑一次：视图每次都用 innerHTML 重建，
       绑在卡片上会随节点一起消失；绑在容器上则一直有效，靠选择器过滤即可。 */
    var bound = false;

    function openLevel(button) {
        if (!button || button.disabled || !BT.levelSheet) return;
        var level = core.levelById(button.dataset.id);
        if (!level) return;
        BT.levelSheet.open(level, allStocks().map(function (item) { return item.stock; }));
    }

    function bindEvents() {
        if (bound) return;
        bound = true;

        container().addEventListener('click', function (event) {
            var card = event.target.closest ? event.target.closest('.level-card') : null;
            if (card) openLevel(card);
        });
    }

    BT.stats = {
        render: render,
        teardown: teardown,
        bindEvents: bindEvents
    };
})(window.BT);
