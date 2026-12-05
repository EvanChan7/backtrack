/* ============================================================
   views/stats.js — 达标统计视图
   ------------------------------------------------------------
   三块内容，全部围绕「推荐日 D0 收盘价」这一个基准：
     1. 概览：平均收盘累计 / 胜率 / 平均做T累计 / 平均最大回撤
     2. 极值：当前分组里最好与最差的那只
     3. 正向达标（D3/D5/D10/D15 涨过 5/10/15/20%）与
        反向达标（D3/D5/D10/D15 跌过 5/10/15/20%），一行两张卡片
   计算全部来自 core/stats.js，口径与详情页共用 core/quote.js。

   档位卡只读不点：点开一档弹出「达标明细」的面板已经去掉 ——
   统计页回答「哪一档有几只」，具体是谁，列表里已经用标签标出来了。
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
            + '<span class="stats-section-desc">以建仓成本为基准</span>'
            + '<span class="stats-section-count">' + summary.tracked + ' / ' + summary.total + ' 只有行情</span>'
            + '</header>'
            + '<div class="stats-grid stats-grid--kpi">'
            + kpiHtml('平均累计', util.formatPercent(summary.avgCumulative),
                '已同步行情的等权平均', quote.trendClass(summary.avgCumulative))
            + kpiHtml('胜率', rate,
                summary.winners + ' 盈 · ' + summary.losers + ' 亏', 'neutral')
            + kpiHtml('平均做T累计', util.formatPercent(summary.avgTTrade),
                '每天顶卖尾盘接回 · 复利', quote.trendClass(summary.avgTTrade))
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
       右侧百分比 = 达标只数 / 已走到该天数的样本，分母不包含「还没到那天」的标的。
       用 div 而不是 button：这一格没有任何可点的地方，不该给出可点的暗示。 */
    function cardHtml(level, tally) {
        var rate = tally.rate;
        var width = rate === null ? 0 : Math.max(rate > 0 ? 1.5 : 0, Math.min(100, rate));
        var rateText = rate === null ? util.NO_DATA : Math.round(rate) + '%';

        return '<div class="level-card is-' + level.family + (tally.count ? '' : ' is-zero') + '">'
            + '<span class="level-head">'
            + '<span class="level-key">' + util.escapeHTML(level.key) + '</span>'
            + '<span class="level-rule">' + util.escapeHTML(level.rule) + '</span>'
            + '</span>'
            + '<span class="level-figure">'
            /* 只数与单位同处一个行盒，基线才咬得住（不同字体族也不飘） */
            + '<span class="level-num">' + tally.count + '<span class="level-unit">只</span></span>'
            + '<span class="level-rate">' + rateText + '</span>'
            + '</span>'
            + '<span class="level-bar"><span class="level-bar-fill" style="width:' + width.toFixed(1) + '%"></span></span>'
            + '</div>';
    }

    function sectionHtml(family, stocks) {
        var levels = core.levelsFor(family);
        var down = family === 'down';

        return '<section class="stats-section">'
            + '<header class="stats-section-head">'
            + '<span class="stats-dot' + (down ? ' is-down' : '') + '" aria-hidden="true"></span>'
            + '<h3 class="stats-section-title">' + (down ? '反向达标' : '正向达标') + '</h3>'
            + '<span class="stats-section-desc">' + (down ? '收盘跌幅超过门槛' : '收盘涨幅超过门槛') + '</span>'
            + '</header>'
            + '<div class="stats-grid stats-grid--levels">'
            + levels.map(function (level) {
                return cardHtml(level, core.tallyOf(stocks, level));
            }).join('')
            + '</div>'
            + '</section>';
    }

    function render() {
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
                + '<div class="empty-desc">录入推荐并同步行情后，这里会按 D3 / D5 / D10 / D15 统计涨跌达标情况</div>'
                + '</div>'
                + '</div>';
            return;
        }

        container().innerHTML = '<div class="stats-view">'
            + head
            + overviewHtml(core.summaryOf(stocks))
            + sectionHtml('up', stocks)
            + sectionHtml('down', stocks)
            + '<p class="stats-note">以推荐日（D0）收盘价为基准，只有走到对应天数且有真实收盘价的股票才进分母；'
            + '右侧百分比是该档达标只数占样本的比例。正向看涨过门槛，反向看跌过门槛。'
            + '「做T累计」假设每天在最高价卖出、次日开盘接回（最后一天收盘接回）并复利滚动，不计手续费与滑点，是理论上限。</p>'
            + '</div>';
    }

    function teardown() { /* 视图外的浮层已全部移除，这里没有需要收尾的东西 */ }

    function bindEvents() { /* 档位卡不再可点，统计页没有需要单独绑的事件 */ }

    BT.stats = {
        render: render,
        teardown: teardown,
        bindEvents: bindEvents
    };
})(window.BT);
